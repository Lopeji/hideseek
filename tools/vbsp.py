"""Source (VBSP) map -> web/maps/<name>.glb, web/maps/<name>_sky.jpg, web/data/<name>.json, web/sounds/<Source path>

usage: python tools/vbsp.py [map.bsp] [name]        (default: game/csgo/maps/seek_house.bsp seek_house)

Everything comes from the game's own files: game/csgo (tools/extract_game.py) and the files packed into the
map, which win over the game's as they do in Source. Brush faces get their real materials (patch materials
resolved through their include), props their real model materials (cdmaterials + texture names + skin), the
sky the map's skyname box. Lighting is the map's own: lightmaps, the baked vertex colours of static props,
leaf ambient cubes. Collision is the map's brushes plus the models' .phy hulls. Doors, buttons, teleports,
ladders and water are written with the settings of their entities, for web/js/house.js.
Game units, Y up: (x, y, z) -> (x, z, -y).
"""
import io
import json
import math
import os
import re
import shutil
import struct
import sys
import tempfile
import zipfile

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcmodel                                                              # noqa: E402
from glb import GLB                                                          # noqa: E402

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
WEB = os.path.join(ROOT, 'web')
GAME = os.path.join(ROOT, 'game', 'csgo')
UNIT = 0.0254
# brush contents (bspflags.h)
SOLID, WINDOW, GRATE, WATER, PLAYERCLIP, LADDER = 0x1, 0x2, 0x8, 0x20, 0x10000, 0x20000000
BLOCKS = SOLID | WINDOW | GRATE | PLAYERCLIP              # MASK_PLAYERSOLID without monsters
SKY_FLAGS = 0x2 | 0x4                                    # sky2d, sky
HIDDEN_FLAGS = SKY_FLAGS | 0x40 | 0x80 | 0x100 | 0x200   # and trigger, nodraw, hint, skip
WORLD_CAP = 1024                                         # largest texture side kept (most are 512 or 1024)
MODEL_CAP = 1024
ATLAS = 1024
QUALITY = 86                                             # WebP quality of colour textures
EXPOSURE = 1.0
CHUNK = 768                                              # props are merged per square of this many units


# ================================================================ small helpers
def up(v):
    """Source (Z up) -> game (Y up) coordinates; works on one vector or an Nx3 array."""
    v = np.asarray(v, float)
    return np.stack([v[..., 0], v[..., 2], -v[..., 1]], -1)


def angle_matrix(pitch, yaw, roll):
    """Source's AngleMatrix: columns are the model's forward, left and up axes."""
    p, y, r = np.radians([pitch, yaw, roll])
    sp, cp, sy, cy, sr, cr = np.sin(p), np.cos(p), np.sin(y), np.cos(y), np.sin(r), np.cos(r)
    return np.array([[cp * cy, sp * sr * cy - cr * sy, sp * cr * cy + sr * sy],
                     [cp * sy, sp * sr * sy + cr * cy, sp * cr * sy - sr * cy],
                     [-sp, sr * cp, cr * cp]])


def encode_light(linear):
    """Linear light -> the stored value: gamma space at half brightness (the shader doubles it)."""
    return np.clip(np.power(np.maximum(np.asarray(linear, float) * EXPOSURE, 0), 1 / 2.2) * 0.5, 0, 1)


def rgbexp(raw):
    """ColorRGBExp32 records (...x4 bytes) -> linear RGB."""
    raw = np.asarray(raw, np.uint8)
    return raw[..., :3] / 255.0 * np.exp2(raw[..., 3].astype(np.int8).astype(float))[..., None]


def lum(rgb):
    return np.asarray(rgb) @ np.array([0.3, 0.59, 0.11])


def vec(s):
    return [float(x) for x in s.replace(',', ' ').split()]


def rounded(v, digits=3):
    return [round(float(x), digits) + 0 for x in v]


def norm(path):
    """A game path as Source looks it up: forward slashes, lower case, no leading slash."""
    return path.replace('\\', '/').lower().strip().lstrip('/')


def texture_name(value):
    """A $basetexture value -> the texture's path under materials/, without extension."""
    t = norm(value)
    t = t[len('materials/'):] if t.startswith('materials/') else t
    return t[:-4] if t.endswith('.vtf') else t


# ================================================================ KeyValues and materials
def _kv_tokens(text):
    """Tokens of KeyValues text, comments dropped (a quoted empty string stays a token)."""
    out = []
    for m in re.finditer(r'//[^\n]*|"([^"\n]*)"?|([{}])|([^\s{}"]+)', text):
        if m.group(0).startswith('//'):
            continue
        out.append(m.group(2) or (m.group(1) if m.group(1) is not None else m.group(3)))
    return out


def parse_kv(text):
    """Valve KeyValues text -> nested [(key, value or list)]."""
    tokens = _kv_tokens(text)
    root, stack, current, key = [], [], None, None
    current = root
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t == '{':
            block = []
            current.append((key or '', block))
            stack.append(current)
            current, key = block, None
        elif t == '}':
            current = stack.pop() if stack else root
            key = None
        elif key is None:
            key = t
        else:
            current.append((key, t))
            key = None
        i += 1
    return root


def parse_vmt(text):
    """{key without the $, lower case: value} of a material's own block (fallback blocks such as
    'LightmappedGeneric_DX9' are ignored), plus 'shader'. A patch keeps 'include', 'insert' and 'replace'."""
    kv = parse_kv(text)
    shader, body = next(((k, v) for k, v in kv if isinstance(v, list)), ('', []))
    out = {'shader': shader.lower()}
    for k, v in body:
        name = k.lower().lstrip('$')
        if isinstance(v, list):
            if out['shader'] == 'patch' and name in ('insert', 'replace'):
                out[name] = {kk.lower().lstrip('$'): vv for kk, vv in v if not isinstance(vv, list)}
            continue
        out.setdefault(name, v)
    return out


def truthy(vmt, key):
    v = str(vmt.get(key, '0')).strip()
    try:
        return float(v) != 0
    except ValueError:
        return v not in ('', '0')


def colour_value(s, default=(1, 1, 1)):
    """'[0.5 1 1]' or '{128 255 255}' -> RGB 0..1."""
    if not s:
        return np.array(default, float)
    s = s.strip()
    nums = [float(x) for x in re.findall(r'-?[\d.]+', s)]
    if not nums:
        return np.array(default, float)
    if len(nums) == 1:
        nums = nums * 3
    c = np.array(nums[:3], float)
    return c / 255 if s.startswith('{') else c


def clean_material(name):
    """'maps/<map>/glass/x_-12_3_40' (cubemap or blend patch) -> 'glass/x': the name a material is shared by."""
    n = norm(name)
    if n.startswith('maps/'):
        n = n.split('/', 2)[2]
        n = re.sub(r'_wvt_patch$', '', n)
        n = re.sub(r'(_-?\d+){3}$', '', n)
    return n


# ================================================================ VTF textures
# image format -> bytes per pixel (block formats are handled apart)
VTF_BPP = {0: 4, 1: 4, 2: 3, 3: 3, 4: 2, 5: 1, 6: 2, 7: 1, 8: 1, 9: 3, 10: 3, 11: 4, 12: 4, 16: 4, 17: 2, 18: 2,
           19: 2, 21: 2, 22: 2, 23: 4, 24: 8, 25: 8, 26: 4}
DXT_BLOCK = {13: 8, 20: 8, 14: 16, 15: 16}


def _mip_size(fmt, w, h):
    if fmt in DXT_BLOCK:
        return max(1, (w + 3) // 4) * max(1, (h + 3) // 4) * DXT_BLOCK[fmt]
    return w * h * VTF_BPP[fmt]


def _dxt(data, w, h, kind):
    """DXT1 / DXT3 / DXT5 block data -> HxWx4."""
    bw, bh = (w + 3) // 4, (h + 3) // 4
    size = 8 if kind == 1 else 16
    a = np.frombuffer(data, np.uint8, bw * bh * size).reshape(bw * bh, size).astype(np.int64)
    col = a if kind == 1 else a[:, 8:]
    c0, c1 = col[:, 0] | col[:, 1] << 8, col[:, 2] | col[:, 3] << 8
    bits = col[:, 4] | col[:, 5] << 8 | col[:, 6] << 16 | col[:, 7] << 24

    def rgb(c):
        return np.stack([(c >> 11) * 255 // 31, (c >> 5 & 63) * 255 // 63, (c & 31) * 255 // 31], 1)

    p0, p1 = rgb(c0), rgb(c1)
    four = np.ones(len(c0), bool) if kind != 1 else c0 > c1
    p2 = np.where(four[:, None], (2 * p0 + p1) // 3, (p0 + p1) // 2)
    p3 = np.where(four[:, None], (p0 + 2 * p1) // 3, 0)
    idx = (bits[:, None] >> (2 * np.arange(16))) & 3
    out = np.zeros((len(c0), 16, 4), np.uint8)
    out[..., :3] = np.stack([p0, p1, p2, p3], 1)[np.arange(len(c0))[:, None], idx]
    out[..., 3] = np.where(~four[:, None] & (idx == 3), 0, 255)
    if kind == 3:
        nibbles = np.stack([a[:, :8] & 15, a[:, :8] >> 4], 2).reshape(-1, 16)
        out[..., 3] = nibbles * 17
    elif kind == 5:
        a0, a1 = a[:, 0], a[:, 1]
        bits = sum(a[:, 2 + i] << (8 * i) for i in range(6))
        pick = (bits[:, None] >> (3 * np.arange(16))) & 7
        table = [a0, a1]
        for k in range(2, 8):
            eight = ((8 - k) * a0 + (k - 1) * a1) // 7
            six = ((6 - k) * a0 + (k - 1) * a1) // 5 if k < 6 else np.full(len(a0), 0 if k == 6 else 255)
            table.append(np.where(a0 > a1, eight, six))
        out[..., 3] = np.stack(table, 1)[np.arange(len(a0))[:, None], pick]
    return out.reshape(bh, bw, 4, 4, 4).transpose(0, 2, 1, 3, 4).reshape(bh * 4, bw * 4, 4)[:h, :w]


def _pixels(fmt, raw, w, h):
    """Uncompressed VTF pixels -> HxWx4 uint8."""
    n = w * h
    if fmt in (24, 25):                                   # RGBA16161616F (HDR, linear) / RGBA16161616
        v = np.frombuffer(raw, '<f2' if fmt == 24 else '<u2', n * 4).reshape(h, w, 4).astype(float)
        if fmt == 25:
            v /= 65535
        rgb = np.power(np.clip(v[..., :3], 0, 1), 1 / 2.2)
        return np.dstack([rgb, np.clip(v[..., 3:], 0, 1)]).__mul__(255).round().astype(np.uint8)
    b = np.frombuffer(raw, np.uint8, n * VTF_BPP[fmt]).reshape(h, w, VTF_BPP[fmt])
    full = np.full((h, w), 255, np.uint8)
    if fmt in (0, 23, 26):                                # RGBA8888, UVWQ8888, UVLX8888
        return b.copy()
    if fmt == 1:                                          # ABGR8888
        return b[..., [3, 2, 1, 0]].copy()
    if fmt in (2, 9):                                     # RGB888
        return np.dstack([b, full])
    if fmt in (3, 10):                                    # BGR888
        return np.dstack([b[..., ::-1], full])
    if fmt == 11:                                         # ARGB8888
        return b[..., [1, 2, 3, 0]].copy()
    if fmt == 12:                                         # BGRA8888
        return b[..., [2, 1, 0, 3]].copy()
    if fmt == 16:                                         # BGRX8888
        return np.dstack([b[..., [2, 1, 0]], full])
    if fmt in (5, 7):                                     # I8 (P8 read as grey)
        return np.dstack([b[..., 0]] * 3 + [full])
    if fmt == 6:                                          # IA88
        return np.dstack([b[..., 0]] * 3 + [b[..., 1]])
    if fmt == 8:                                          # A8
        return np.dstack([full, full, full, b[..., 0]])
    if fmt == 22:                                         # UV88
        return np.dstack([b[..., 0], b[..., 1], np.zeros_like(full), full])
    v = b[..., 0].astype(np.uint16) | b[..., 1].astype(np.uint16) << 8
    if fmt == 4:                                          # RGB565: red in the low bits
        r, g, bl, a = v & 31, v >> 5 & 63, v >> 11, None
    elif fmt == 17:                                       # BGR565
        bl, g, r, a = v & 31, v >> 5 & 63, v >> 11, None
    elif fmt in (18, 21):                                 # BGRX5551 / BGRA5551
        bl, g, r = v & 31, v >> 5 & 31, v >> 10 & 31
        a = (v >> 15) * 255 if fmt == 21 else None
        g = g * 63 // 31
    elif fmt == 19:                                       # BGRA4444
        c = [(v >> s & 15) * 17 for s in (0, 4, 8, 12)]
        return np.dstack([c[2], c[1], c[0], c[3]]).astype(np.uint8)
    else:
        raise ValueError(f'VTF format {fmt} not supported')
    return np.dstack([r * 255 // 31, g * 255 // 63, bl * 255 // 31,
                      full if a is None else a]).astype(np.uint8)


def decode_vtf(data, frame=0):
    """Mip 0 of one frame (face 0, slice 0) of a VTF file as an RGBA image."""
    if data[:4] != b'VTF\0':
        raise ValueError('not a VTF file')
    major, minor, header = struct.unpack_from('<3I', data, 4)
    w, h, flags, frames = struct.unpack_from('<HHIH', data, 16)
    fmt, mips, low_fmt, low_w, low_h = struct.unpack_from('<iBiBB', data, 52)
    mips, frames = max(mips, 1), max(frames, 1)
    depth = struct.unpack_from('<H', data, 63)[0] if minor >= 2 else 1
    faces = (7 if minor < 5 else 6) if flags & 0x4000 else 1
    if flags & 0x4000 and minor >= 1 and struct.unpack_from('<H', data, 26)[0] == 0xFFFF:
        faces = 6
    start = None
    if minor >= 3:
        count = struct.unpack_from('<I', data, 68)[0]
        for k in range(count):
            tag, offset = struct.unpack_from('<4sI', data, 80 + k * 8)
            if tag[:3] == b'\x30\0\0':
                start = offset
    if start is None:
        start = header + (_mip_size(low_fmt, low_w, low_h) if low_fmt >= 0 and low_w else 0)
    per_mip = [_mip_size(fmt, max(1, w >> m), max(1, h >> m)) * max(1, depth >> m) for m in range(mips)]
    at = start + sum(per_mip[m] * frames * faces for m in range(1, mips))     # mips are stored smallest first
    at += min(frame, frames - 1) * faces * per_mip[0]
    size = _mip_size(fmt, w, h)
    raw = data[at:at + size]
    if len(raw) < size:                                    # a file that does not follow its header: the tail
        raw = data[-size:]
    if fmt in DXT_BLOCK:
        px = _dxt(raw, w, h, {13: 1, 20: 1, 14: 3, 15: 5}[fmt])
    else:
        px = _pixels(fmt, raw, w, h)
    return Image.fromarray(np.ascontiguousarray(px), 'RGBA')


def alpha_mode(vmt, image):
    """OPAQUE, MASK (cut-outs: fences, rails, grates, leaves) or BLEND (glass)."""
    if not (truthy(vmt, 'translucent') or truthy(vmt, 'alphatest')):
        return 'OPAQUE'
    a = np.asarray(image.convert('RGBA'))[..., 3]
    if a.min() >= 250:
        return 'OPAQUE'
    if truthy(vmt, 'alphatest'):
        return 'MASK'
    mid, clear = ((a > 25) & (a < 230)).mean(), (a <= 25).mean()
    return 'MASK' if clear > 0.01 and mid < 0.25 else 'BLEND'


def fit(image, cap):
    w, h = image.size
    k = cap / max(w, h)
    return image if k >= 1 else image.resize((max(1, round(w * k)), max(1, round(h * k))), Image.LANCZOS)


# ================================================================ the game's files
class Game:
    """Files by game path: packed in the map first (Source searches the map's pak first), then game/csgo."""

    def __init__(self, pak=None, root=GAME):
        self.root, self.pak = root, pak
        self.packed = {n.lower(): n for n in pak.namelist()} if pak else {}
        self.files = {}
        for base, _, names in os.walk(root):
            for n in names:
                full = os.path.join(base, n)
                self.files[norm(os.path.relpath(full, root))] = full
        self.images, self.vmts, self.tmp = {}, {}, None

    def has(self, path):
        path = norm(path)
        return path in self.packed or path in self.files

    def read(self, path):
        path = norm(path)
        if path in self.packed:
            return self.pak.read(self.packed[path])
        if path in self.files:
            with open(self.files[path], 'rb') as f:
                return f.read()
        raise KeyError(path)

    def disk(self, path):
        """A path on disk for a game file (packed files are written to a scratch folder)."""
        path = norm(path)
        if path in self.packed:
            if self.tmp is None:
                self.tmp = tempfile.mkdtemp(prefix='vbsp_')
            out = os.path.join(self.tmp, *path.split('/'))
            if not os.path.exists(out):
                os.makedirs(os.path.dirname(out), exist_ok=True)
                with open(out, 'wb') as f:
                    f.write(self.read(path))
            return out
        if path in self.files:
            return self.files[path]
        raise KeyError(path)

    def model_disk(self, name):
        """The .mdl on disk with its .vvd/.vtx/.phy beside it."""
        stem = norm(name)[:-4]
        for ext in ('.vvd', '.dx90.vtx', '.vtx', '.dx80.vtx', '.phy'):
            if self.has(stem + ext):
                self.disk(stem + ext)
        return self.disk(stem + '.mdl')

    def vmt(self, name):
        """A material's parsed .vmt (patch materials resolved), by name with or without 'materials/'."""
        name = norm(name)
        name = name[len('materials/'):] if name.startswith('materials/') else name
        name = name[:-4] if name.endswith('.vmt') else name
        if name not in self.vmts:
            vmt = parse_vmt(self.read(f'materials/{name}.vmt').decode('latin-1'))
            if vmt['shader'] == 'patch':
                base = dict(self.vmt(vmt['include']))
                base.update(vmt.get('insert', {}))
                base.update(vmt.get('replace', {}))
                vmt = base
            self.vmts[name] = vmt
        return self.vmts[name]

    def image(self, texture, frame=0):
        texture = norm(texture)
        texture = texture[len('materials/'):] if texture.startswith('materials/') else texture
        texture = texture[:-4] if texture.endswith('.vtf') else texture
        texture = texture_name(texture)
        key = (texture, frame)
        if key not in self.images:
            self.images[key] = decode_vtf(self.read(f'materials/{texture}.vtf'), frame)
        return self.images[key]

    def material(self, name):
        """(RGBA image, vmt) of a material; raises KeyError if there is none."""
        vmt = self.vmt(name)
        texture = vmt.get('basetexture')
        if vmt['shader'] == 'water':                      # no colour texture: its normal map stands in
            texture = vmt.get('normalmap') or vmt.get('bumpmap')
        if not texture:
            raise KeyError(name)
        return self.image(texture), vmt

    def close(self):
        if self.tmp:
            shutil.rmtree(self.tmp, ignore_errors=True)


# ================================================================ sound scripts
class Sounds:
    """game_sounds*.txt: sound name -> {'waves': [paths under sound/], 'volume', 'soundlevel', 'pitch'}."""

    def __init__(self, game):
        self.game, self.table = game, {}
        files = []
        if game.has('scripts/game_sounds_manifest.txt'):
            for k, v in parse_kv(game.read('scripts/game_sounds_manifest.txt').decode('latin-1'))[0][1]:
                if k.lower() in ('precache_file', 'preload_file', 'declare_file'):
                    files.append(v)
        for f in files:
            if game.has(f):
                for name, body in parse_kv(game.read(f).decode('latin-1', 'replace')):
                    if isinstance(body, list):
                        self.table.setdefault(name.lower(), body)

    def get(self, name):
        """{'waves', 'volume', 'soundlevel', 'pitch'} of a sound name or a plain .wav path; None if unknown."""
        if not name or name in ('0', 'DoorSound.Null'):
            return None
        if name.lower().endswith(('.wav', '.mp3')):
            waves, body = [name], []
        else:
            body = self.table.get(name.lower())
            if body is None:
                return None
            waves = []
            for k, v in body:
                if k.lower() == 'wave':
                    waves.append(v)
                elif k.lower() == 'rndwave' and isinstance(v, list):
                    waves += [vv for kk, vv in v if kk.lower() == 'wave']
        out = {'waves': [], 'volume': 1.0, 'soundlevel': 75, 'pitch': [100, 100]}
        for k, v in body:
            if isinstance(v, list):
                continue
            k = k.lower()
            if k == 'volume':
                nums = re.findall(r'[\d.]+', v)
                out['volume'] = float(nums[-1]) if nums and v != 'VOL_NORM' else 1.0
            elif k == 'soundlevel':
                level = re.findall(r'\d+', v)
                out['soundlevel'] = int(level[0]) if level else {'SNDLVL_NORM': 75, 'SNDLVL_NONE': 0}.get(v, 75)
            elif k == 'pitch':
                nums = [float(x) for x in re.findall(r'[\d.]+', v)] or [100]
                out['pitch'] = [nums[0], nums[-1]] if v != 'PITCH_NORM' else [100, 100]
        for w in waves:
            path = norm(w).lstrip('*#@)^<>(}!?$&~`+%')
            if self.game.has('sound/' + path):
                out['waves'].append(path)
        return out if out['waves'] else None

    def copy(self, sound, web):
        for path in sound['waves']:
            target = os.path.join(web, 'sounds', *path.split('/'))
            if not os.path.exists(target):
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, 'wb') as f:
                    f.write(self.game.read('sound/' + path))


# ================================================================ the glTF under construction
class Scene:
    def __init__(self, game, haze=None):
        self.g = GLB()
        self.game = game
        self.haze = haze
        self.repeat = self.g.sampler(9729, 9987)
        self.textures, self.materials, self.nodes, self.extras, self.pivots = {}, {}, {}, {}, {}

    def texture(self, key, image, opaque, cap):
        cache_key = (key, opaque)
        if cache_key not in self.textures:
            image = fit(image, cap)
            image = image.convert('RGB') if opaque else image.convert('RGBA')
            buf = io.BytesIO()
            image.save(buf, 'WEBP', quality=QUALITY, method=6)
            g = self.g
            g.use('EXT_texture_webp')
            if 'extensionsRequired' not in g.j:
                g.j['extensionsRequired'] = []
            if 'EXT_texture_webp' not in g.j['extensionsRequired']:
                g.j['extensionsRequired'].append('EXT_texture_webp')
            img = g._add('images', {'bufferView': g.view(buf.getvalue()), 'mimeType': 'image/webp', 'name': key})
            self.textures[cache_key] = g._add('textures', {'sampler': self.repeat,
                                                           'extensions': {'EXT_texture_webp': {'source': img}}})
        return self.textures[cache_key]

    def material(self, key, image, alpha='OPAQUE', double=False, lightmapped=False, cap=WORLD_CAP, **flags):
        """A glTF material. flags become extras: water, decal, selfillum, unlit, additive, skybox."""
        ident = (key, alpha, double, lightmapped, json.dumps(flags, sort_keys=True))
        if ident not in self.materials:
            extras = {'source': True, 'lightmapped': lightmapped, 'fullbright': False}
            extras.update({k: v for k, v in flags.items() if v})
            if self.haze:
                extras['haze'], extras['hazeColor'] = self.haze
            keep_alpha = alpha != 'OPAQUE' or flags.get('selfillum')
            m = {'name': f'{key}#{len(self.materials)}',
                 'pbrMetallicRoughness': {'baseColorTexture': {'index': self.texture(key, image, not keep_alpha, cap)},
                                          'metallicFactor': 0},
                 'extras': extras}
            if alpha != 'OPAQUE':
                m['alphaMode'] = alpha
                if alpha == 'MASK':
                    m['alphaCutoff'] = 0.4
            if double:
                m['doubleSided'] = True
            self.materials[ident] = self.g._add('materials', m)
        return self.materials[ident]

    def depth_only(self):
        """The material of sky brushes: drawn into the depth buffer only."""
        if 'sky' not in self.materials:
            self.materials['sky'] = self.g._add('materials', {'name': 'skybox', 'extras': {'source': True,
                                                'skybox': True, 'lightmapped': False, 'fullbright': False}})
        return self.materials['sky']

    def add(self, node, material, pos, uv, tris, uv1=None, colour=None):
        """Append indexed triangles to the primitive (node, material). pos: game units, relative to the node."""
        p = self.nodes.setdefault(node, {}).setdefault(material, {'n': 0, 'pos': [], 'uv': [], 'uv1': [],
                                                                  'colour': [], 'idx': []})
        p['pos'].append(np.asarray(pos, float) * UNIT)
        p['uv'].append(np.asarray(uv, float))
        if uv1 is not None:
            p['uv1'].append(np.asarray(uv1, float))
        if colour is not None:
            p['colour'].append(np.asarray(colour, float))
        p['idx'].append(np.asarray(tris).reshape(-1) + p['n'])
        p['n'] += len(pos)

    def write(self, path, lightmap):
        g = self.g
        for node, prims in self.nodes.items():
            out = []
            for material, p in prims.items():
                att = {'POSITION': g.accessor(np.concatenate(p['pos']).astype(np.float32), minmax=True),
                       'TEXCOORD_0': g.accessor(np.concatenate(p['uv']).astype(np.float32))}
                if p['uv1']:
                    att['TEXCOORD_1'] = g.accessor(np.concatenate(p['uv1']).astype(np.float32))
                if p['colour']:
                    c = np.clip(np.concatenate(p['colour']) * 255 + 0.5, 0, 255).astype(np.uint8)
                    att['COLOR_0'] = g.accessor(np.hstack([c, np.full((len(c), 1), 255, np.uint8)]), normalized=True)
                idx = np.concatenate(p['idx'])
                idx = idx.astype(np.uint16 if p['n'] < 65535 else np.uint32)
                out.append({'attributes': att, 'indices': g.accessor(idx, target=34963), 'material': material})
            n = {'name': node, 'mesh': g._add('meshes', {'name': node, 'primitives': out})}
            if node in self.pivots:
                n['translation'] = [float(v) * UNIT for v in self.pivots[node]]
            if node in self.extras:
                n['extras'] = self.extras[node]
            g.j['scenes'][0]['nodes'].append(g._add('nodes', n))
        clamp = g.sampler(9729, 9729, 33071)
        g.j['scenes'][0]['extras'] = {'lightmapTexture': g.texture(Image.fromarray(lightmap), clamp, 'lightmap')}
        g.write(path)


# ================================================================ the map file
class Bsp:
    def __init__(self, path):
        with open(path, 'rb') as f:
            d = self.d = f.read()
        if d[:4] != b'VBSP':
            raise ValueError(f'{path}: not a Source map')
        self.lumps = [struct.unpack_from('<iiii', d, 8 + i * 16) for i in range(64)]
        self.planes = self.recs(1, '<4fi')
        self.texdata = self.recs(2, '<3f5i')
        self.verts = np.array(self.recs(3, '<3f'))
        self.nodes = self.recs(5, '<3i6h2H2h')
        self.texinfo = self.recs(6, '<16f2i')
        hdr = bool(self.lump(58)) and bool(self.lump(53))
        self.faces = self.recs(58 if hdr else 7, '<HBBihhhh4Bif2i2iiHHI')
        self.light = self.lump(53 if hdr else 8)
        self.leafs = self.recs(10, '<ihh6h4Hh2x')
        self.edges = self.recs(12, '<2H')
        self.surfedges = [r[0] for r in self.recs(13, '<i')]
        self.models = self.recs(14, '<9f3i')
        self.leafbrushes = [r[0] for r in self.recs(17, '<H')]
        self.brushes = self.recs(18, '<3i')
        self.sides = self.recs(19, '<H3h')
        self.strdata = self.lump(43)
        self.strtable = [r[0] for r in self.recs(44, '<i')]
        self.ambient_index = self.recs(51 if self.lump(51) else 52, '<2H')
        self.ambient = np.frombuffer(self.lump(55) or self.lump(56), np.uint8).reshape(-1, 28)
        pak = self.lump(40)
        self.pak = zipfile.ZipFile(io.BytesIO(pak)) if pak else None
        self.packed = set(self.pak.namelist()) if pak else set()
        self.entities = [dict(re.findall(r'"([^"]*)"\s*"([^"]*)"', block))
                         for block in re.findall(r'\{([^{}]*)\}', self.lump(0).decode('latin-1'))]

    def lump(self, i):
        o, n = self.lumps[i][:2]
        return self.d[o:o + n]

    def recs(self, i, fmt):
        return list(struct.iter_unpack(fmt, self.lump(i)))

    def texname(self, ti):
        o = self.strtable[self.texdata[self.texinfo[ti][17]][3]]
        return self.strdata[o:self.strdata.index(b'\0', o)].decode('latin-1')

    def ring(self, face):
        """The corners of a face, clockwise seen from the front, in the model's own coordinates."""
        first, count = face[3], face[4]
        return np.array([self.verts[self.edges[abs(se)][0 if se >= 0 else 1]]
                         for se in self.surfedges[first:first + count]])

    def model_faces(self, model):
        first, count = self.models[model][10], self.models[model][11]
        return self.faces[first:first + count]

    def brush_indices(self, model):
        found, stack = set(), [self.models[model][9]]
        while stack:
            n = stack.pop()
            if n < 0:
                leaf = self.leafs[-1 - n]
                found.update(self.leafbrushes[leaf[11]:leaf[11] + leaf[12]])
            else:
                stack += self.nodes[n][1:3]
        return sorted(found)

    def brush_solid(self, i, origin, corners=False):
        """A brush as {'p': planes [nx, ny, nz, dist] in game coordinates, 'a'/'b': bounds} (+ 'v': corners)."""
        first, count, _ = self.brushes[i]
        ps, src = [], []
        for planenum, _, _, _ in self.sides[first:first + count]:
            nx, ny, nz, dist, _ = self.planes[planenum]
            dist += nx * origin[0] + ny * origin[1] + nz * origin[2]
            n = [float(v) for v in up((nx, ny, nz))]
            ps.append([round(v, 5) + 0 for v in n] + [round(dist, 3)])
            src.append((np.array(n), dist))
        points = brush_corners(src)
        lo, hi = (points.min(0), points.max(0)) if len(points) else (np.zeros(3), np.zeros(3))
        out = {'p': ps, 'a': rounded(lo), 'b': rounded(hi)}
        if corners:
            out['v'] = [rounded(p, 2) for p in points]
        return out

    def solids_of(self, model, origin, mask=BLOCKS, corners=False):
        return [self.brush_solid(i, origin, corners) for i in self.brush_indices(model) if self.brushes[i][2] & mask]

    def static_props(self):
        game = self.lump(35)
        out = []
        for k in range(struct.unpack_from('<i', game, 0)[0]):
            gid, _, version, ofs, ln = struct.unpack_from('<4sHHii', game, 4 + k * 16)
            if gid != b'prps':
                continue
            b = self.d[ofs:ofs + ln]
            count = struct.unpack_from('<i', b, 0)[0]
            names = [b[4 + i * 128:132 + i * 128].split(b'\0')[0].decode() for i in range(count)]
            o = 4 + count * 128
            o += 4 + struct.unpack_from('<i', b, o)[0] * 2
            n = struct.unpack_from('<i', b, o)[0]
            o += 4
            size = (len(b) - o) // max(n, 1)
            for i in range(n):
                at = o + i * size
                values = struct.unpack_from('<6f', b, at)
                kind, _, _, solid, flags, skin = struct.unpack_from('<3HBBi', b, at + 24)
                tint = (1.0, 1.0, 1.0)
                if version >= 7 and size >= 68:            # diffuse modulation (rendercolor) after the fade data
                    tint = tuple(v / 255 for v in struct.unpack_from('<3B', b, at + (64 if version >= 8 else 60)))
                scale = struct.unpack_from('<f', b, at + 76)[0] if version >= 11 and size >= 80 else 1.0
                out.append({'model': names[kind], 'origin': values[:3], 'angles': values[3:], 'solid': solid != 0,
                            'index': i, 'scale': scale or 1.0, 'kind': 'static', 'skin': skin, 'tint': tint,
                            'flags': 0})
        return out


def brush_corners(planes):
    """The corners of a convex brush from its planes [(normal, dist)] (n . x <= dist inside)."""
    pts = []
    n = len(planes)
    for i in range(n):
        for j in range(i + 1, n):
            for k in range(j + 1, n):
                m = np.array([planes[i][0], planes[j][0], planes[k][0]])
                if abs(np.linalg.det(m)) < 1e-6:
                    continue
                p = np.linalg.solve(m, [planes[i][1], planes[j][1], planes[k][1]])
                if all(nn @ p <= d + 0.01 for nn, d in planes):
                    pts.append(p)
    if not pts:
        return np.zeros((0, 3))
    return np.unique(np.round(np.array(pts), 2), axis=0)


# ================================================================ lightmaps and brush faces
class Atlas:
    def __init__(self, size=ATLAS):
        self.size = size
        self.pixels = np.zeros((size, size, 3), np.uint8)
        self.cursor = [0, 0, 0]                       # x, y, row height
        self.neutral = self.add(np.tile((encode_light([0.6] * 3) * 255).astype(np.uint8), (2, 2, 1)))

    def add(self, block):
        h, w = block.shape[:2]
        c = self.cursor
        if c[0] + w > self.size:
            c[0], c[1], c[2] = 0, c[1] + c[2] + 1, 0
        if c[1] + h > self.size:
            raise ValueError('lightmap atlas full')
        x, y = c[0], c[1]
        self.pixels[y:y + h, x:x + w] = block
        c[0] += w + 1
        c[2] = max(c[2], h)
        return x, y

    def used(self):
        return self.pixels[:self.cursor[1] + self.cursor[2] + 1]


def face_uv(ring, ti, texdata):
    """Texture coordinates of a face's corners: the texture vectors over the material's size in the map."""
    uv = np.stack([ring @ np.array(ti[0:3]) + ti[3], ring @ np.array(ti[4:7]) + ti[7]], 1) / np.array(texdata[4:6])
    return uv - np.floor(uv.min(0))


def brush_material(scene, name):
    """(material index) for a brush face's material name, or raise KeyError."""
    image, vmt = scene.game.material(name)
    key = clean_material(name)
    shader = vmt['shader']
    water = shader == 'water'
    flags = {'water': water, 'decal': truthy(vmt, 'decal'), 'additive': truthy(vmt, 'additive'),
             'selfillum': truthy(vmt, 'selfillum'), 'glass': shader == 'shatteredglass' or key.startswith('glass/')}
    if water:
        flags['fogColor'] = rounded(colour_value(vmt.get('fogcolor'), (0, 0, 0)), 4)
        flags['fogEnd'] = float(vmt.get('fogend', 400) or 400)
    if shader in ('unlitgeneric',):
        flags['unlit'] = True
    mode = 'BLEND' if water else alpha_mode(vmt, image)
    return scene.material(key, image, mode, truthy(vmt, 'nocull'), lightmapped=True, **flags)


def add_faces(scene, atlas, bsp, model, node, offset):
    """The visible faces of a brush model; offset: added to its own coordinates (entity origin minus pivot)."""
    missing = set()
    for f in bsp.model_faces(model):
        ti = bsp.texinfo[f[5]]
        source = bsp.texname(f[5])
        if ti[16] & SKY_FLAGS or source.lower() in ('tools/toolsskybox', 'tools/toolsskybox2d'):
            # not drawn, but it hides whatever lies behind (other rooms of the map): the sky shows there
            ring = bsp.ring(f)[::-1]
            tris = [(0, i, i + 1) for i in range(1, len(ring) - 1)]
            scene.add(node, scene.depth_only(), up(ring + offset), np.zeros((len(ring), 2)), tris)
            continue
        if ti[16] & HIDDEN_FLAGS or source.lower().startswith('tools/'):
            continue
        try:
            material = brush_material(scene, source)
        except KeyError:
            missing.add(source)
            continue
        ring = bsp.ring(f)[::-1]                      # Source winds clockwise
        uv = face_uv(ring, ti, bsp.texdata[ti[17]])
        ofs, w, h = f[12], f[16] + 1, f[17] + 1
        if ofs >= 0:
            # the first w*h samples are the flat lightmap (bumped faces store three directional ones after it)
            linear = rgbexp(np.frombuffer(bsp.light, np.uint8, w * h * 4, ofs).reshape(h, w, 4))
            x, y = atlas.add((encode_light(linear) * 255 + 0.5).astype(np.uint8))
            s = np.clip(ring @ np.array(ti[8:11]) + ti[11] - f[14], 0, f[16])
            t = np.clip(ring @ np.array(ti[12:15]) + ti[15] - f[15], 0, f[17])
            uv1 = np.stack([x + s + 0.5, y + t + 0.5], 1) / atlas.size
        else:
            uv1 = np.tile((np.array(atlas.neutral) + 1) / atlas.size, (len(ring), 1))
        tris = [(0, i, i + 1) for i in range(1, len(ring) - 1)]
        scene.add(node, material, up(ring + offset), uv, tris, uv1=uv1)
    return missing


# ================================================================ light for models
class Light:
    """What a model standing at a point receives: the leaf's ambient cube, scaled up to the floor's lightmap."""

    def __init__(self, bsp):
        self.bsp = bsp
        floors = []
        for f in bsp.model_faces(0):
            nx, ny, nz, dist, _ = bsp.planes[f[0]]
            sign = -1 if f[1] else 1
            if nz * sign < 0.7 or f[12] < 0 or bsp.texinfo[f[5]][16] & HIDDEN_FLAGS:
                continue
            floors.append((bsp.ring(f), f, np.array([nx, ny, nz]) * sign, dist * sign))
        self.floors = floors
        self.boxes = np.array([np.concatenate([r.min(0), r.max(0)]) for r, _, _, _ in floors])

    def cube(self, p):
        bsp = self.bsp
        n = bsp.models[0][9]
        while n >= 0:
            planenum, front, back = bsp.nodes[n][:3]
            nx, ny, nz, dist, _ = bsp.planes[planenum]
            n = front if nx * p[0] + ny * p[1] + nz * p[2] - dist >= 0 else back
        leaf = -1 - n
        count, first = bsp.ambient_index[leaf]
        if not count:
            return None
        box = np.array(bsp.leafs[leaf][3:9], float)
        samples = bsp.ambient[first:first + count]
        spots = box[:3] + samples[:, 24:27] / 255.0 * (box[3:] - box[:3])
        best = samples[np.argmin(((spots - p) ** 2).sum(1))]
        # +x -x +y -y +z -z; unlike lightmaps the cubes are already in 0..1 units, so no division by 255
        return rgbexp(best[:24].reshape(6, 4)) * 255

    def floor(self, p):
        """Linear lightmap colour of the floor under p, or None."""
        if not len(self.floors):
            return None
        near = np.nonzero((self.boxes[:, 0] <= p[0]) & (self.boxes[:, 3] >= p[0]) & (self.boxes[:, 1] <= p[1])
                          & (self.boxes[:, 4] >= p[1]) & (self.boxes[:, 2] <= p[2] + 8))[0]
        best = None
        for i in near:
            ring, f, n, dist = self.floors[i]
            z = (dist - n[0] * p[0] - n[1] * p[1]) / n[2]
            if z > p[2] + 8 or (best and z <= best[0]):
                continue
            edge = np.roll(ring, -1, 0) - ring
            side = edge[:, 0] * (p[1] - ring[:, 1]) - edge[:, 1] * (p[0] - ring[:, 0])
            if (side <= 0.01).all() or (side >= -0.01).all():
                best = (z, f)
        if not best:
            return None
        z, f = best
        ti = self.bsp.texinfo[f[5]]
        v = np.array([p[0], p[1], z])
        w, h = f[16] + 1, f[17] + 1
        s = int(min(max(v @ np.array(ti[8:11]) + ti[11] - f[14], 0), f[16]) + 0.5)
        t = int(min(max(v @ np.array(ti[12:15]) + ti[15] - f[15], 0), f[17]) + 0.5)
        raw = np.frombuffer(self.bsp.light, np.uint8, w * h * 4, f[12]).reshape(h, w, 4)
        return rgbexp(raw[max(t - 1, 0):t + 2, max(s - 1, 0):s + 2]).reshape(-1, 3).mean(0)

    def at(self, p, normals):
        """Stored light values (see encode_light) for surfaces with the Source-space `normals` around p."""
        p = np.asarray(p, float)
        cube = None
        for off in ((0, 0, 0), (0, 0, 12), (12, 0, 0), (-12, 0, 0), (0, 12, 0), (0, -12, 0), (0, 0, 32)):
            found = self.cube(p + off)
            if found is not None and found.max() > 0:
                cube = found
                break
        floor = self.floor(p)
        if cube is None:
            cube = np.tile(floor if floor is not None else np.full(3, 0.15), (6, 1))
        ratio = 1.5 if floor is None else float(np.clip(lum(floor) / max(lum(cube[4]), 1e-4), 1, 3))
        normals = np.asarray(normals, float)
        square = normals ** 2
        out = sum(square[:, a, None] * np.where(normals[:, a, None] >= 0, cube[2 * a], cube[2 * a + 1])
                  for a in range(3))
        return encode_light(out * ratio)


def vertex_light(bsp, prop, path, loaded):
    """The map compiler's baked colours of a static prop: (per mesh Nx3 matching `loaded` or None, mean or None)."""
    name = next((n for n in (f'sp_hdr_{prop["index"]}.vhv', f'sp_{prop["index"]}.vhv') if n in bsp.packed), None)
    if not name:
        return None, None
    data = bsp.pak.read(name)
    checksum, count = struct.unpack_from('<I', data, 4)[0], struct.unpack_from('<i', data, 20)[0]
    baked = []
    for k in range(count):
        lod, n, ofs = struct.unpack_from('<III', data, 40 + k * 28)
        if lod == 0:
            baked.append(np.frombuffer(data, np.uint8, n * 4, ofs).reshape(-1, 4)[:, 2::-1] / 255.0)   # BGRA
    if not baked or not sum(len(b) for b in baked):
        return None, None
    mean = np.concatenate(baked).mean(0)
    mdl = srcmodel.MDL(path)
    if checksum != mdl.checksum & 0xffffffff:
        return None, mean
    # baked colours are in the order of the strip-group vertices; srcmodel returns sorted unique vertices
    vtx = srcmodel._read(srcmodel._find_vtx(path[:-4]))
    meshes = []
    for sizes in ((25, 27), (33, 35)):
        try:
            meshes = srcmodel._vtx_meshes(vtx, mdl, *sizes)
            break
        except (ValueError, struct.error):
            pass
    if len(meshes) != len(baked) or len(meshes) != len(loaded):
        return None, mean
    out = []
    for (mesh, model, ids, _), colours, part in zip(meshes, baked, loaded):
        used, inverse = np.unique(model['firstvertex'] + mesh['vertexoffset'] + ids, return_inverse=True)
        if len(colours) != len(ids) or len(used) != len(part[1]):
            return None, mean
        c = np.zeros((len(used), 3))
        c[inverse.reshape(-1)] = colours
        out.append(c)
    return out, mean


# ================================================================ collision of models
def phy_convexes(data):
    """The convex pieces of a .phy: [(points Nx3 in Source units, triangles Mx3)]."""
    header, _, solids = struct.unpack_from('<iii', data, 0)
    at, out = header, []
    for _ in range(solids):
        size = struct.unpack_from('<i', data, at)[0]
        start = at + 4
        at = start + size
        base = start + 28 if data[start:start + 4] == b'VPHY' else start
        stack = [base + struct.unpack_from('<i', data, base + 32)[0]]      # root of the ledge tree
        while stack:
            node = stack.pop()
            right, ledge = struct.unpack_from('<ii', data, node)
            if right:
                stack += [node + right, node + 28]
                continue
            ledge += node
            points = struct.unpack_from('<i', data, ledge)[0]
            count = struct.unpack_from('<h', data, ledge + 12)[0]
            tris = np.array([[v & 0xffff for v in struct.unpack_from('<4I', data, ledge + 16 + i * 16)[1:]]
                             for i in range(count)])
            used, inverse = np.unique(tris, return_inverse=True)
            pts = np.array([struct.unpack_from('<3f', data, ledge + points + int(i) * 16) for i in used])
            # IVP keeps metres with its own axes
            out.append((np.stack([pts[:, 0], pts[:, 2], -pts[:, 1]], 1) / UNIT, inverse.reshape(tris.shape)))
    return out


def convex_brush(points, tris, corners=False):
    """A collision brush (planes + bounds, game coordinates) around a convex piece, with axial bevels."""
    points = np.asarray(points, float)
    lo, hi = points.min(0), points.max(0)
    centre = points.mean(0)
    planes, seen = [], set()

    def add(n, dist):
        key = tuple(np.round(n, 3) + 0) + (round(float(dist), 1),)
        if key not in seen:
            seen.add(key)
            planes.append([round(float(v), 5) + 0 for v in n] + [round(float(dist), 3)])

    for a, b, c in np.asarray(tris):
        n = np.cross(points[b] - points[a], points[c] - points[a])
        length = np.linalg.norm(n)
        if length < 1e-3:
            continue
        n = n / length
        if n @ (centre - points[a]) > 0:
            n = -n
        add(n, (points @ n).max())
    for axis in range(3):
        for sign in (1, -1):
            n = np.zeros(3)
            n[axis] = sign
            add(n, hi[axis] if sign > 0 else -lo[axis])
    out = {'p': planes, 'a': rounded(lo), 'b': rounded(hi)}
    if corners:
        out['v'] = [rounded(p, 2) for p in np.unique(np.round(points, 2), axis=0)]
    return out


# the twelve triangles of box_corners()
BOX_TRIS = [(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1), (2, 3, 7), (2, 7, 6), (0, 2, 6),
            (0, 6, 4), (1, 5, 7), (1, 7, 3)]


def box_corners(lo, hi):
    return np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])], float)


def overlaps(brush, lo, hi):
    """Does the box lo..hi intersect the brush (by the same plane test the game uses)."""
    centre, half = (np.array(lo, float) + hi) / 2, (np.array(hi, float) - lo) / 2
    return all(np.dot(p[:3], centre) - p[3] - np.abs(p[:3]) @ half < -0.01 for p in brush['p'])


def ray_brushes(brushes, start, direction, limit=4096.0):
    """Distance from start along direction (game coordinates) to the first brush."""
    best = limit
    for b in brushes:
        near, far = 0.0, best
        for p in b['p']:
            speed = float(np.dot(p[:3], direction))
            gap = p[3] - float(np.dot(p[:3], start))
            if abs(speed) < 1e-9:
                if gap < 0:
                    break
            elif speed < 0:
                near = max(near, gap / speed)
            else:
                far = min(far, gap / speed)
            if near > far:
                break
        else:
            best = near
    return best


# ================================================================ props
class Models:
    def __init__(self, game):
        self.game, self.cache = game, {}

    def get(self, name):
        name = norm(name)
        if name not in self.cache:
            path = self.game.model_disk(name)
            mdl = srcmodel.MDL(path)
            parts = srcmodel.load(path)
            pos = np.concatenate([p[1] for p in parts])
            hulls = []
            phy = name[:-4] + '.phy'
            if self.game.has(phy):
                hulls = phy_convexes(self.game.read(phy))
            self.cache[name] = {'path': path, 'mdl': mdl, 'parts': parts, 'lo': pos.min(0), 'hi': pos.max(0),
                                'hulls': hulls, 'keyvalues': model_keyvalues(mdl)}
        return self.cache[name]

    def material(self, model, mesh_material, skin=0):
        """The game path of a mesh's material (materials/ left off), for a skin, or None."""
        mdl = model['mdl']
        name = mesh_material
        if skin and mdl.skins and mesh_material in mdl.textures:
            t0 = mdl.textures.index(mesh_material)
            cols = [j for j, t in enumerate(mdl.skins[0]) if t == t0]
            if cols and skin < len(mdl.skins):
                name = mdl.textures[mdl.skins[skin][cols[0]]]
        for folder in mdl.cdmaterials or ['']:
            candidate = norm(folder + '/' + name).replace('//', '/').strip('/')
            if self.game.has(f'materials/{candidate}.vmt'):
                return candidate
        return None


def model_keyvalues(mdl):
    """The model's embedded keyvalues (prop_data, door_options...) as parsed KeyValues."""
    d = mdl.data
    try:
        at, size = struct.unpack_from('<ii', d, 312)
    except struct.error:
        return []
    if not size or at <= 0 or at + size > len(d):
        return []
    kv = parse_kv(d[at:at + size].split(b'\0')[0].decode('latin-1'))
    return kv_find(kv, 'mdlkeyvalue') or kv          # the blocks sit inside an 'mdlkeyvalue' block


def kv_find(kv, *path):
    """Value at a path of keys (case-insensitive) in parsed KeyValues, or None."""
    node = kv
    for key in path:
        if not isinstance(node, list):
            return None
        node = next((v for k, v in node if k.lower() == key.lower()), None)
        if node is None:
            return None
    return node


def entity_props(entities):
    out = []
    for e in entities:
        cls, model = e.get('classname', ''), e.get('model', '')
        if not cls.startswith('prop_') or cls == 'prop_door_rotating' or not model.endswith('.mdl') or 'origin' not in e:
            continue
        out.append({'model': model, 'origin': vec(e['origin']), 'angles': vec(e.get('angles', '0 0 0')),
                    'scale': float(e.get('modelscale', 1) or 1), 'kind': cls, 'index': None,
                    'flags': int(e.get('spawnflags', 0) or 0), 'solid': e.get('solid', '6') != '0',
                    'skin': int(float(e.get('skin', 0) or 0)),
                    'tint': [v / 255 for v in vec(e.get('rendercolor', '255 255 255'))]})
    return out


def prop_solids(prop, model, matrix, origin):
    """The brushes of a placed model, or [] where players pass through it."""
    if not prop['solid']:
        return []
    if prop['kind'].startswith('prop_physics'):
        debris = prop['flags'] & 4
        loose_and_small = not prop['flags'] & 8 and (model['hi'] - model['lo']).max() < 24
        if debris or loose_and_small:                 # cups, paper and the like are kicked aside
            return []

    def place(points):
        return up(points @ matrix.T + origin)

    if model['hulls']:
        return [convex_brush(place(points), tris) for points, tris in model['hulls']]
    # no .phy: Source gives such a model no vphysics collision; solid 2 (bbox) uses its hull box
    if prop['kind'] == 'static':
        return []
    return [convex_brush(place(box_corners(model['lo'], model['hi'])), BOX_TRIS)]


def model_look(scene, models, model, mesh_material, skin):
    """(material index, colour multiplier RGB, unlit) of one mesh of a model, or None if it has no material."""
    path = models.material(model, mesh_material, skin)
    if path is None:
        return None
    vmt = scene.game.vmt(path)
    texture = vmt.get('basetexture')
    if not texture or not scene.game.has(f'materials/{texture_name(texture)}.vtf'):
        return None
    image = scene.game.image(texture)
    unlit = vmt['shader'] in ('unlitgeneric',)
    mode = alpha_mode(vmt, image)
    material = scene.material('models/' + path.split('models/', 1)[-1] if 'models/' in path else path, image, mode,
                              truthy(vmt, 'nocull'), cap=MODEL_CAP, selfillum=truthy(vmt, 'selfillum'),
                              unlit=unlit, additive=truthy(vmt, 'additive'))
    tint = colour_value(vmt.get('color2') or vmt.get('color'))
    return material, tint, unlit


def place_prop(scene, models, node, bsp, light, prop, model, matrix, origin, missing):
    parts = model['parts']
    baked, mean = vertex_light(bsp, prop, model['path'], parts) if prop['kind'] == 'static' else (None, None)
    normal_matrix = np.linalg.inv(matrix).T
    centre = matrix @ ((model['lo'] + model['hi']) / 2) + origin
    tint = np.array(prop.get('tint', (1, 1, 1)), float)
    for k, (material, pos, normals, uv, tris) in enumerate(parts):
        look = model_look(scene, models, model, material, prop.get('skin', 0))
        if look is None:
            missing.add(f'{prop["model"]}: {material}')
            continue
        index, own_tint, unlit = look
        pos, uv = pos.astype(float), uv.astype(float)
        world = pos @ matrix.T + origin
        n = normals.astype(float) @ normal_matrix.T
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)
        if unlit:
            lit = np.full((len(pos), 3), 0.5)                 # the shader doubles it: the texture as it is
        elif baked is not None:
            lit = baked[k]
        elif mean is not None:
            lit = mean * (0.8 + 0.3 * np.maximum(n[:, 2:3], 0))
        else:
            lit = light.at(centre, n)
        scene.add(node, index, up(world), uv, tris, colour=lit * tint * own_tint)


def pose_turn(model):
    """The quarter turn about Z from a model's vertices to the pose of its physics hull. The vertices of an
    animated model (a hinged door) are stored a quarter turn away from the pose the game draws."""
    if not model['hulls']:
        return np.eye(3)
    hull = np.concatenate([points for points, _ in model['hulls']])
    mesh = np.concatenate([part[1] for part in model['parts']]).astype(float)

    def misfit(turn):
        turned = mesh @ turn.T
        return np.abs(turned.min(0) - hull.min(0)).sum() + np.abs(turned.max(0) - hull.max(0)).sum()
    return min((np.round(angle_matrix(0, yaw, 0)) for yaw in (0, 90, 180, 270)), key=misfit)


# ================================================================ doors, buttons and other entities
SF_DOOR_ROTATE_BACKWARDS, SF_DOOR_ONEWAY, SF_DOOR_NO_AUTO_RETURN = 2, 16, 32
SF_DOOR_ROTATE_ROLL, SF_DOOR_ROTATE_PITCH, SF_DOOR_PUSE, SF_DOOR_PTOUCH = 64, 128, 256, 1024
# func_breakable material -> its break sound (func_break.cpp)
BREAK_SOUNDS = {0: 'Breakable.MatGlass', 1: 'Breakable.MatWood', 2: 'Breakable.MatMetal', 3: 'Breakable.MatFlesh',
                4: 'Breakable.MatConcrete', 5: 'Breakable.MatCeilingTile', 6: 'Breakable.Computer',
                7: 'Breakable.MatGlass', 8: 'Breakable.MatConcrete'}


def sound_entry(sounds, name, web, used):
    s = sounds.get(name)
    if not s:
        return None
    sounds.copy(s, web)
    used.add(name)
    return {'name': name, **s}


def model_bounds_box(bsp, m, origin):
    """(centre, size) in game coordinates of a brush model's bounds (vbsp spreads them by 1 unit)."""
    lo, hi = np.array(bsp.models[m][0:3]) + origin, np.array(bsp.models[m][3:6]) + origin
    a, b = up(lo), up(hi)
    return rounded((a + b) / 2, 2), rounded(np.abs(b - a), 2)


def brush_door(scene, atlas, bsp, e, index, sounds, web, used):
    """A func_door, func_door_rotating or func_breakable: its faces in a node of its own, pivoted at its origin."""
    cls, m = e['classname'], int(e['model'][1:])
    origin = np.array(vec(e.get('origin', '0 0 0')))
    node = f'door{index}'
    missing = add_faces(scene, atlas, bsp, m, node, np.zeros(3))
    scene.pivots[node] = up(origin)
    scene.extras[node] = {'door': index}
    flags = int(e.get('spawnflags', 0) or 0)
    centre, size = model_bounds_box(bsp, m, origin)
    door = {'kind': {'func_door': 'linear', 'func_door_rotating': 'rotating'}.get(cls, 'breakable'),
            'name': e.get('targetname', ''), 'solids': bsp.solids_of(m, origin, corners=True),
            'centre': centre, 'size': size, 'pivot': rounded(up(origin), 2), 'flags': flags,
            'gate': e.get('targetname') == 'PorteT', 'breakable': cls == 'func_breakable', 'sounds': {}}
    if cls == 'func_breakable':
        door['health'] = int(float(e.get('health', 1) or 1))
        door['material'] = int(e.get('material', 0) or 0)
        s = sound_entry(sounds, BREAK_SOUNDS.get(door['material']), web, used)
        if s:
            door['sounds']['break'] = s
        return door, missing
    door['speed'] = float(e.get('speed', 100) or 100)
    door['wait'] = float(e.get('wait', 4) or 0)
    door['forceClosed'] = e.get('forceclosed', '0') == '1'
    door['lip'] = float(e.get('lip', 0) or 0)
    for key, slot in (('noise1', 'move'), ('noise2', 'stop'), ('startclosesound', 'closeMove'),
                      ('closesound', 'closeStop'), ('locked_sound', 'locked'), ('unlocked_sound', 'unlocked')):
        s = sound_entry(sounds, e.get(key), web, used)
        if s:
            door['sounds'][slot] = s
    door['loopMove'] = e.get('loopmovesound', '0') == '1'
    if cls == 'func_door':
        # CBaseDoor::Spawn: movedir is an angle; the door moves its size along it (less 2, the bounds' spread)
        # less the lip
        p, y, r = vec(e.get('movedir', '0 0 0'))
        direction = angle_matrix(p, y, r)[:, 0]
        size_src = np.array(bsp.models[m][3:6]) - np.array(bsp.models[m][0:3]) - 2
        travel = abs(direction @ size_src) - door['lip']
        door['move'] = rounded(up(direction * travel), 3)
    else:
        axis = np.array([0, 0, 1.0])                  # yaw
        if flags & SF_DOOR_ROTATE_ROLL:
            axis = np.array([1.0, 0, 0])
        elif flags & SF_DOOR_ROTATE_PITCH:
            axis = np.array([0, 1.0, 0])
        a = vec(e.get('angles', '0 0 0'))
        # a change of yaw turns about world Z, of pitch about the yawed Y, of roll about the yawed and pitched X
        if flags & SF_DOOR_ROTATE_PITCH:
            axis = angle_matrix(0, a[1], 0) @ axis
        elif flags & SF_DOOR_ROTATE_ROLL:
            axis = angle_matrix(a[0], a[1], 0) @ axis
        door['axis'] = rounded(up(axis), 5)
        distance = float(e.get('distance', 90) or 90)
        door['distance'] = -distance if flags & SF_DOOR_ROTATE_BACKWARDS else distance
        door['yawDoor'] = not (flags & (SF_DOOR_ROTATE_ROLL | SF_DOOR_ROTATE_PITCH))
    return door, missing


def prop_door(scene, models, light, e, index, sounds, web, used):
    """A prop_door_rotating: its mesh in a node of its own pivoted at the hinge, its .phy hull as the brush."""
    model = models.get(e['model'])
    origin = np.array(vec(e['origin']))
    angles = vec(e.get('angles', '0 0 0'))
    matrix = angle_matrix(*angles) @ pose_turn(model)
    node = f'door{index}'
    scene.pivots[node] = up(origin)
    scene.extras[node] = {'door': index}
    missing = set()
    skin = int(float(e.get('skin', 0) or 0))
    for material, pos, normals, uv, tris in model['parts']:
        look = model_look(scene, models, model, material, skin)
        if look is None:
            missing.add(f'{e["model"]}: {material}')
            continue
        index_material, tint, _ = look
        pos, uv = pos.astype(float), uv.astype(float)
        n = normals.astype(float) @ matrix.T
        front = n @ matrix[:, 1] >= 0                 # each side is lit by the room it faces
        lit = np.zeros_like(pos)
        for side, sign in ((front, 1), (~front, -1)):
            if side.any():
                lit[side] = light.at(origin + matrix @ np.array([24.0, 16.0 * sign, 0.0]), n[side])
        scene.add(node, index_material, up(pos @ matrix.T), uv, tris, colour=lit * tint)
    place = angle_matrix(*angles)                     # the hull is already in the drawn pose
    solids = [convex_brush(up(points @ place.T + origin), tris, corners=True) for points, tris in model['hulls']]
    if not solids:
        lo, hi = model['lo'].copy(), model['hi'].copy()
        solids = [convex_brush(up(box_corners(lo, hi) @ matrix.T + origin), BOX_TRIS, corners=True)]
    pts = np.concatenate([np.array(s['v']) for s in solids])
    a, b = pts.min(0), pts.max(0)
    flags = int(e.get('spawnflags', 0) or 0)
    door = {'kind': 'prop', 'name': e.get('targetname', ''), 'solids': solids,
            'centre': rounded((a + b) / 2, 2), 'size': rounded(b - a, 2), 'pivot': rounded(up(origin), 2),
            'axis': [0, 1, 0], 'forward': rounded(up(angle_matrix(*angles)[:, 0]), 5),
            'distance': float(e.get('distance', 90) or 90), 'speed': float(e.get('speed', 100) or 100),
            'wait': float(e.get('returndelay', -1) or 0), 'opendir': int(e.get('opendir', 0) or 0),
            'flags': flags, 'forceClosed': e.get('forceclosed', '0') == '1',
            'gate': False, 'breakable': False, 'sounds': {}}
    # door_options in the model: the sounds of its surface and of its handle (hardware)
    options = kv_find(model['keyvalues'], 'door_options') or []
    defaults = kv_find(options, 'defaults') or []
    hardware = kv_find(options, f'hardware{e.get("hardware", "1")}') or []
    names = {'move': kv_find(defaults, 'move'), 'open': kv_find(defaults, 'open'),
             'close': kv_find(defaults, 'close'), 'locked': kv_find(hardware, 'locked'),
             'unlocked': kv_find(hardware, 'unlocked')}
    for key, override in (('open', 'soundopenoverride'), ('close', 'soundcloseoverride'),
                          ('move', 'soundmoveoverride'), ('locked', 'soundlockedoverride'),
                          ('unlocked', 'soundunlockedoverride')):
        if e.get(override):
            names[key] = e[override]
    for slot, name in names.items():
        s = sound_entry(sounds, name, web, used)
        if s:
            door['sounds'][slot] = s
    return door, missing


def outputs(e, key):
    """An entity output 'target<ESC>input<ESC>param<ESC>delay<ESC>times' (or with commas) -> list of dicts."""
    out = []
    for k, v in e.items():
        if k != key:
            continue
        parts = v.split('\x1b') if '\x1b' in v else v.split(',')
        if len(parts) >= 4:
            out.append({'target': parts[0], 'input': parts[1], 'param': parts[2],
                        'delay': float(parts[3] or 0)})
    return out


def ladders_of(bsp, world_solids):
    """Climbable faces of the CONTENTS_LADDER brushes: {a, b: the brush grown 2 units out of the face, n: the
    face's outward normal}. Source finds a ladder by tracing the hull 2 units into it (CGameMovement::LadderMove)."""
    out = []
    for i in bsp.brush_indices(0):
        if not bsp.brushes[i][2] & LADDER:
            continue
        brush = bsp.brush_solid(i, (0, 0, 0), corners=True)
        pts = np.array(brush['v'])
        lo, hi = pts.min(0), pts.max(0)
        for p in brush['p']:
            n, dist = np.array(p[:3]), p[3]
            if abs(n[1]) > 0.7:
                continue
            on = pts[np.abs(pts @ n - dist) < 0.05]
            if len(on) < 3:
                continue
            face_lo, face_hi = on.min(0), on.max(0)
            if (face_hi - face_lo)[[0, 2]].max() < 4 or face_hi[1] - face_lo[1] < 16:
                continue
            centre = (face_lo + face_hi) / 2
            probe = centre + n * 18
            if any(overlaps(s, probe - [2, 8, 2], probe + [2, 8, 2]) for s in world_solids):
                continue                              # against a wall: not a face to climb
            a, b = lo.copy(), hi.copy()
            grow = n * 2
            a = np.minimum(a, a + grow)
            b = np.maximum(b, b + grow)
            out.append({'a': rounded(a, 2), 'b': rounded(b, 2), 'n': rounded(n, 4)})
    return out


def spawn(e):
    return {'pos': [round(float(v), 2) for v in up(vec(e['origin']))], 'yaw': vec(e.get('angles', '0 0 0'))[1] - 90}


# ================================================================ the sky
# the sides of a Source sky box, as GL_DrawSkyBox lays them out (Quake II's st_to_vec): for each suffix, the
# Source axis each of (s, t, depth) runs along, signed, s and t from -1 to 1 across the picture
SKY_SIDES = {'rt': ((0, -1, 0), (0, 0, 1), (1, 0, 0)), 'lf': ((0, 1, 0), (0, 0, 1), (-1, 0, 0)),
             'bk': ((1, 0, 0), (0, 0, 1), (0, 1, 0)), 'ft': ((-1, 0, 0), (0, 0, 1), (0, -1, 0)),
             'up': ((0, -1, 0), (-1, 0, 0), (0, 0, 1)), 'dn': ((0, -1, 0), (1, 0, 0), (0, 0, -1))}


def _bilinear(image, x, y):
    """image[y, x] at fractional positions (pixel centres at .5), clamped."""
    h, w = image.shape[:2]
    x, y = np.clip(x - 0.5, 0, w - 1), np.clip(y - 0.5, 0, h - 1)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = (x - x0)[..., None], (y - y0)[..., None]
    x1, y1 = np.minimum(x0 + 1, w - 1), np.minimum(y0 + 1, h - 1)
    return ((image[y0, x0] * (1 - fx) + image[y0, x1] * fx) * (1 - fy)
            + (image[y1, x0] * (1 - fx) + image[y1, x1] * fx) * fy)


def sky_panorama(faces, width=4096):
    """An equirectangular picture (three.js's mapping, game axes) of a Source sky box {suffix: RGB image}."""
    height = width // 2
    u = (np.arange(width) + 0.5) / width
    v = 1 - (np.arange(height) + 0.5) / height
    lon, lat = np.meshgrid((u - 0.5) * 2 * math.pi, (v - 0.5) * math.pi)
    game = np.stack([np.cos(lat) * np.cos(lon), np.sin(lat), np.cos(lat) * np.sin(lon)], -1)
    d = np.stack([game[..., 0], -game[..., 2], game[..., 1]], -1)       # back to Source axes
    out = np.zeros((height, width, 3))
    best = np.full((height, width), -np.inf)
    for suffix, (s_axis, t_axis, depth_axis) in SKY_SIDES.items():
        if suffix not in faces:
            continue
        depth = d @ np.array(depth_axis, float)
        here = (depth > best) & (depth > 0)
        best = np.where(here, depth, best)
        if not here.any():
            continue
        picture = np.asarray(faces[suffix].convert('RGB'), float)
        ph, pw = picture.shape[:2]
        s = (d[here] @ np.array(s_axis, float)) / depth[here]
        t = (d[here] @ np.array(t_axis, float)) / depth[here]
        out[here] = _bilinear(picture, (s + 1) / 2 * pw, (1 - (t + 1) / 2) * ph)
    return Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8), 'RGB')


def sky_faces(game, skyname):
    faces = {}
    for suffix in SKY_SIDES:
        try:
            vmt = game.vmt(f'skybox/{skyname}{suffix}')
            faces[suffix] = game.image(vmt.get('basetexture') or f'skybox/{skyname}{suffix}')
        except KeyError:
            pass
    return faces


# ================================================================ main
def convert(src, name, web=WEB, game_root=GAME):
    bsp = Bsp(src)
    ents = bsp.entities
    game = Game(bsp.pak, game_root)
    sounds = Sounds(game)
    used_sounds = set()
    fog = next((e for e in ents if e.get('classname') == 'env_fog_controller' and e.get('fogenable') == '1'), None)
    haze = fog and ([round(float(fog['fogstart']) * UNIT, 2), round(float(fog['fogend']) * UNIT, 2),
                     float(fog.get('fogmaxdensity', 1))], [round(v / 255, 4) for v in vec(fog['fogcolor'])])
    scene = Scene(game, haze)
    atlas = Atlas()
    for folder in ('maps', 'data', 'sounds'):
        os.makedirs(os.path.join(web, folder), exist_ok=True)

    missing = add_faces(scene, atlas, bsp, 0, 'world', np.zeros(3))
    solids = bsp.solids_of(0, (0, 0, 0))
    water = bsp.solids_of(0, (0, 0, 0), WATER)

    doors, teleports, buttons = [], [], []
    targets = {e['targetname']: e for e in ents
               if e.get('classname') == 'info_teleport_destination' and 'targetname' in e}
    for e in ents:
        cls, model = e.get('classname'), e.get('model', '')
        if not model.startswith('*'):
            continue
        m = int(model[1:])
        origin = np.array(vec(e.get('origin', '0 0 0')))
        lo, hi = bsp.models[m][0:3], bsp.models[m][3:6]
        if cls in ('func_door', 'func_door_rotating', 'func_breakable'):
            door, lost = brush_door(scene, atlas, bsp, e, len(doors), sounds, web, used_sounds)
            missing |= lost
            doors.append(door)
        elif cls == 'trigger_teleport':
            dest = targets.get(e.get('target'))
            if not dest:
                continue
            a = up([lo[0] + origin[0], hi[1] + origin[1], lo[2] + origin[2]])
            b = up([hi[0] + origin[0], lo[1] + origin[1], hi[2] + origin[2]])
            teleports.append({'a': rounded(a, 2), 'b': rounded(b, 2), 'to': rounded(up(vec(dest['origin'])), 2),
                              'yaw': vec(dest.get('angles', '0 0 0'))[1] - 90, 'name': e.get('targetname', ''),
                              'enabled': e.get('StartDisabled', '0') != '1'})
        elif cls == 'func_button':
            missing |= add_faces(scene, atlas, bsp, m, 'world', origin)
            solids += bsp.solids_of(m, origin)
            centre, size = model_bounds_box(bsp, m, origin)
            flags = int(e.get('spawnflags', 0) or 0)
            buttons.append({'centre': centre, 'size': size, 'name': e.get('targetname', ''), 'flags': flags,
                            'use': bool(flags & 1024), 'wait': float(e.get('wait', 1) or 0),
                            'outputs': outputs(e, 'OnPressed')})
        elif cls in ('func_illusionary', 'func_brush', 'func_wall'):
            missing |= add_faces(scene, atlas, bsp, m, 'world', origin)
            if cls != 'func_illusionary':
                solids += bsp.solids_of(m, origin)

    light = Light(bsp)
    models = Models(game)
    world_solids = list(solids)
    props = bsp.static_props() + entity_props(ents)
    prop_boxes, unsolid = [], 0
    for prop in props:
        model = models.get(prop['model'])
        origin = np.array(prop['origin'], float)
        matrix = angle_matrix(*prop['angles']) * prop['scale']
        cell = (int(origin[0] // CHUNK), int(origin[1] // CHUNK))
        place_prop(scene, models, f'props_{cell[0]}_{cell[1]}', bsp, light, prop, model, matrix, origin, missing)
        brushes = prop_solids(prop, model, matrix, origin)
        unsolid += not brushes
        prop_boxes += [(prop['model'], b) for b in brushes]

    prop_doors = [e for e in ents if e.get('classname') == 'prop_door_rotating']
    for e in prop_doors:
        door, lost = prop_door(scene, models, light, e, len(doors), sounds, web, used_sounds)
        missing |= lost
        doors.append(door)
    if missing:
        raise SystemExit('no material for: ' + ', '.join(sorted(missing)))

    hiders = [spawn(e) for e in ents if e.get('classname') == 'info_player_counterterrorist']
    seekers = [spawn(e) for e in ents if e.get('classname') == 'info_player_terrorist']
    for s in hiders + seekers:
        x, y, z = s['pos']
        for model, brush in prop_boxes:
            if overlaps(brush, (x - 16, y + 2, z - 16), (x + 16, y + 72, z + 16)):
                print(f'warning: spawn {s["pos"]} is inside {model}')
    solids += [b for _, b in prop_boxes]
    ladders = ladders_of(bsp, world_solids)

    skyname = next((e.get('skyname') for e in ents if e.get('classname') == 'worldspawn'), None)
    faces = sky_faces(game, skyname) if skyname else {}
    sky_image = None
    if faces:
        sky_panorama(faces).save(os.path.join(web, 'maps', name + '_sky.jpg'), 'JPEG', quality=90)
        sky_image = f'maps/{name}_sky.jpg'

    lo, hi = bsp.models[0][0:3], bsp.models[0][3:6]
    box = {'a': [lo[0] - 64, lo[2] - 64, -hi[1] - 64], 'b': [hi[0] + 64, hi[2] + 64, -lo[1] + 64]}
    data = {'solids': solids, 'box': box, 'ladders': ladders, 'water': water, 'sky': '#8fb4d9',
            'sky_image': sky_image, 'skyname': skyname, 'doors': doors, 'buttons': buttons,
            'teleports': teleports, 'spawns': hiders, 'seekerSpawns': seekers}
    scene.write(os.path.join(web, 'maps', name + '.glb'), atlas.pixels)
    with open(os.path.join(web, 'data', name + '.json'), 'w') as f:
        json.dump(data, f, separators=(',', ':'))
    game.close()

    triangles = sum(len(i) for prims in scene.nodes.values() for p in prims.values() for i in p['idx']) // 3
    calls = sum(len(prims) for prims in scene.nodes.values())
    size = os.path.getsize(os.path.join(web, 'maps', name + '.glb'))
    print(f'{name}: {len(props)} props ({unsolid} walk-through), {len(doors)} doors ({len(prop_doors)} model doors), '
          f'{len(buttons)} buttons, {len(solids)} solids ({len(prop_boxes)} from props), {len(teleports)} teleports, '
          f'{len(ladders)} ladder faces, {len(water)} water brushes, {len(hiders)} hider + {len(seekers)} seeker spawns')
    print(f'{triangles} triangles, {calls} primitives, {len(scene.materials)} materials, '
          f'{len(scene.textures)} textures, glb {size / 1e6:.1f} MB, lightmap rows {atlas.cursor[1] + atlas.cursor[2]}, '
          f'{len(used_sounds)} sounds')
    return data


if __name__ == '__main__':
    args = sys.argv[1:]
    convert(args[0] if args else os.path.join(GAME, 'maps', 'seek_house.bsp'), args[1] if len(args) > 1 else 'seek_house')
