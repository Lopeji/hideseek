"""Source (VBSP) map -> web/maps/<name>.glb, web/maps/<name>_sky.jpg, web/data/<name>.json, web/arenas/<name>.json

usage: python tools/vbsp.py <map.bsp> <name>
Textures, models and the sky come from maps_src/cs/assets (textures/<material>.png + .vmt, models/<path>.mdl,
extras/sky/panorama.png) and from the files packed into the map. Lighting is the map's own: lightmaps, the
baked vertex colours of static props, leaf ambient cubes. Collision is the map's brushes plus the models' .phy
hulls. The models come without textures, so their materials are coloured by name (LOOKS below).
Game units, Y up: (x, y, z) -> (x, z, -y).
"""
import io
import itertools
import json
import math
import os
import re
import struct
import sys
import zipfile

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcmodel                                                              # noqa: E402
from glb import GLB                                                          # noqa: E402

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
WEB = os.path.join(ROOT, 'web')
ASSETS = os.path.join(ROOT, 'maps_src', 'cs', 'assets')
UNIT = 0.0254
SOLID, WINDOW, GRATE, PLAYERCLIP = 1, 2, 8, 0x10000
BLOCKS = SOLID | WINDOW | GRATE | PLAYERCLIP
SKY_FLAGS = 0x2 | 0x4                                    # sky2d, sky
HIDDEN_FLAGS = SKY_FLAGS | 0x40 | 0x80 | 0x100 | 0x200   # and trigger, nodraw, hint, skip
DOORS = ('func_door', 'func_door_rotating', 'func_breakable')
TEXTURE_CAP = 512
ATLAS = 1024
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
    return [float(x) for x in s.split()]


# ================================================================ textures and materials
def clean_material(name):
    """'maps/<map>/glass/x_-12_3_40' (cubemap or blend patch) -> 'glass/x'."""
    n = name.replace('\\', '/').lower()
    if n.startswith('maps/'):
        n = n.split('/', 2)[2]
        n = re.sub(r'_wvt_patch$', '', n)
        n = re.sub(r'(_-?\d+){3}$', '', n)
    return n


def parse_vmt(text):
    """{key without the $: value} of a .vmt; nested blocks are flattened, the first value wins."""
    out = {}
    for line in text.splitlines():
        line = line.split('//', 1)[0]
        for m in re.finditer(r'"?\$(\w+)"?[ \t]+(?:"([^"]*)"|([^\s{}"]+))', line):
            out.setdefault(m.group(1).lower(), m.group(2) if m.group(2) is not None else m.group(3))
    return out


def truthy(vmt, key):
    return vmt.get(key, '0').strip() not in ('0', '')


def _dxt(data, w, h, five):
    """DXT1 (five=False) or DXT5 -> HxWx4."""
    bw, bh = (w + 3) // 4, (h + 3) // 4
    size = 16 if five else 8
    a = np.frombuffer(data, np.uint8, bw * bh * size).reshape(bw * bh, size).astype(np.int64)
    col = a[:, 8:] if five else a
    c0, c1 = col[:, 0] | col[:, 1] << 8, col[:, 2] | col[:, 3] << 8
    bits = col[:, 4] | col[:, 5] << 8 | col[:, 6] << 16 | col[:, 7] << 24

    def rgb(c):
        return np.stack([(c >> 11) * 255 // 31, (c >> 5 & 63) * 255 // 63, (c & 31) * 255 // 31], 1)

    p0, p1 = rgb(c0), rgb(c1)
    four = np.ones(len(c0), bool) if five else c0 > c1
    p2 = np.where(four[:, None], (2 * p0 + p1) // 3, (p0 + p1) // 2)
    p3 = np.where(four[:, None], (p0 + 2 * p1) // 3, 0)
    idx = (bits[:, None] >> (2 * np.arange(16))) & 3
    out = np.zeros((len(c0), 16, 4), np.uint8)
    out[..., :3] = np.stack([p0, p1, p2, p3], 1)[np.arange(len(c0))[:, None], idx]
    out[..., 3] = np.where(~four[:, None] & (idx == 3), 0, 255)
    if five:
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


def decode_vtf(data):
    """The largest mip of a VTF file (DXT1, DXT5, BGR(A)8888, RGBA8888) as an RGBA image."""
    if data[:4] != b'VTF\0':
        raise ValueError('not a VTF file')
    w, h = struct.unpack_from('<HH', data, 16)
    fmt = struct.unpack_from('<i', data, 52)[0]
    if fmt in (13, 20, 15):
        five = fmt == 15
        size = ((w + 3) // 4) * ((h + 3) // 4) * (16 if five else 8)
        return Image.fromarray(_dxt(data[-size:], w, h, five), 'RGBA')   # mips are stored smallest first
    layouts = {0: (4, [0, 1, 2, 3]), 12: (4, [2, 1, 0, 3]), 3: (3, [2, 1, 0])}
    if fmt not in layouts:
        raise ValueError(f'VTF format {fmt} not supported')
    n, order = layouts[fmt]
    px = np.frombuffer(data[-w * h * n:], np.uint8).reshape(h, w, n)[..., order]
    if n == 3:
        px = np.dstack([px, np.full((h, w), 255, np.uint8)])
    return Image.fromarray(np.ascontiguousarray(px), 'RGBA')


def alpha_mode(vmt, image):
    """OPAQUE, MASK (cut-outs: fences, rails, grates) or BLEND (glass)."""
    if not (truthy(vmt, 'translucent') or truthy(vmt, 'alphatest')):
        return 'OPAQUE'
    a = np.asarray(image.convert('RGBA'))[..., 3]
    if a.min() >= 250:
        return 'OPAQUE'
    if truthy(vmt, 'alphatest'):
        return 'MASK'
    mid, clear = ((a > 25) & (a < 230)).mean(), (a <= 25).mean()
    return 'MASK' if clear > 0.01 and mid < 0.25 else 'BLEND'


def fit(image, cap=TEXTURE_CAP):
    w, h = image.size
    k = cap / max(w, h)
    return image if k >= 1 else image.resize((max(1, round(w * k)), max(1, round(h * k))), Image.LANCZOS)


def police_paint():
    """A police car's side view: black, with white doors. 1 pixel = 1 unit, y -128..128, z 0..128."""
    im = Image.new('RGBA', (256, 128), (34, 36, 42, 255))
    ImageDraw.Draw(im).rectangle([100, 84, 168, 116], fill=(212, 212, 208, 255))
    return im


def calm(image, amount=0.65):
    """An image faded towards its mean colour: water is seen mostly by reflection, not by its texture."""
    rgb = image.convert('RGB')
    mean = Image.new('RGB', rgb.size, tuple(int(v) for v in np.asarray(rgb).reshape(-1, 3).mean(0)))
    return Image.blend(rgb, mean, amount).convert('RGBA')


GRAIN = 0.94                                              # the mean of grain_texture()


def grain_texture(size=128):
    """A faint tiling speckle, so that the plain colours of the untextured models do not look like plastic."""
    rng = np.random.default_rng(1)
    fy, fx = np.meshgrid(np.fft.fftfreq(size), np.fft.fftfreq(size), indexing='ij')

    def noise(blur):
        out = np.fft.ifft2(np.fft.fft2(rng.standard_normal((size, size))) * np.exp(-(fx ** 2 + fy ** 2) * blur)).real
        return out / out.std()
    value = np.clip((GRAIN + 0.026 * noise(8) + 0.022 * noise(400)) * 255, 0, 255).astype(np.uint8)
    return Image.fromarray(np.dstack([value, value, value, np.full_like(value, 255)]), 'RGBA')


def box_uv(pos, normals, units=64):
    """Texture coordinates from the position, projected along each vertex's largest normal axis (game units)."""
    axis = np.abs(normals).argmax(1)
    u = np.where(axis == 0, pos[:, 1], pos[:, 0])
    v = np.where(axis == 2, pos[:, 1], pos[:, 2])
    return np.stack([u, v], 1) / units


def leaf_texture(kind, size=256):
    """Cut-out foliage for the leaf cards of models that come without textures."""
    rng = np.random.default_rng(3 if kind == 'frond' else 11)
    s = size * 2
    im = Image.new('RGBA', (s, s), (62, 92, 40, 0))
    d = ImageDraw.Draw(im)

    def leaf(x, y, angle, length, width, colour):
        c, sn = math.cos(angle), math.sin(angle)
        outline = [(0, 0), (0.25, 0.5), (0.55, 0.45), (1, 0), (0.55, -0.45), (0.25, -0.5)]
        d.polygon([(x + a * length * c - b * width * sn, y + a * length * sn + b * width * c) for a, b in outline],
                  fill=colour + (255,))
        d.line([(x, y), (x + 0.9 * length * c, y + 0.9 * length * sn)],
               fill=tuple(int(v * 0.72) for v in colour) + (255,), width=max(1, s // 256))

    def green():
        k = rng.uniform(0.7, 1.25)
        return tuple(int(min(v * k, 255)) for v in (72, 112, 44))

    if kind == 'frond':                       # a stem from the bottom to the tip with leaflets on both sides
        d.line([(s / 2, s), (s / 2, s * 0.04)], fill=(70, 84, 38, 255), width=s // 40)
        for i in range(19):
            y = s * (0.95 - 0.047 * i)
            length = s * (0.47 * (1 - (i / 22) ** 1.5) + 0.03)
            for side in (-1, 1):
                leaf(s / 2, y, -math.pi / 2 + side * rng.uniform(0.95, 1.2), length, s * 0.075, green())
        leaf(s / 2, s * 0.14, -math.pi / 2, s * 0.13, s * 0.05, green())
    else:                                     # a ragged clump of leaves
        for _ in range(330):
            r, a = math.sqrt(rng.random()) * s * 0.40, rng.uniform(0, 2 * math.pi)
            turn = a + rng.uniform(-1, 1)
            leaf(s / 2 + r * math.cos(a), s / 2 + r * math.sin(a), turn, s * rng.uniform(0.08, 0.13), s * 0.055, green())
    return im.resize((size, size), Image.LANCZOS)


class Assets:
    """Textures by material name, from the asset folder or else from the map's packed files."""

    def __init__(self, root, pak):
        self.root, self.pak = root, pak
        self.packed = {n.lower(): n for n in pak.namelist()} if pak else {}
        self.cache = {}

    def material(self, name):
        """(RGBA image, vmt dict) of a cleaned material name; raises KeyError if there is none."""
        if name in self.cache:
            return self.cache[name]
        stem = os.path.join(self.root, 'textures', *name.split('/'))
        vmt = {}
        if os.path.exists(stem + '.png'):
            if os.path.exists(stem + '.vmt'):
                with open(stem + '.vmt', encoding='latin-1') as f:
                    vmt = parse_vmt(f.read())
            with Image.open(stem + '.png') as im:
                image = im.convert('RGBA')
        else:
            packed = self.packed.get(f'materials/{name}.vmt')
            if packed:
                vmt = parse_vmt(self.pak.read(packed).decode('latin-1'))
            base = vmt.get('basetexture', name).replace('\\', '/').lower()
            packed = self.packed.get(f'materials/{base}.vtf')
            if not packed:
                raise KeyError(name)
            image = decode_vtf(self.pak.read(packed))
        self.cache[name] = (image, vmt)
        return self.cache[name]


# ================================================================ the glTF under construction
class Scene:
    def __init__(self, assets, haze=None):
        self.g = GLB()
        self.assets = assets
        self.haze = haze
        self.repeat = self.g.sampler(9729, 9987)
        self.textures, self.materials, self.nodes, self.extras = {}, {}, {}, {}
        self.generated = {
            # 'flat': plain colour comes from the vertices (the game's footsteps take it for wood)
            'flat': grain_texture,
            'water': lambda: calm(assets.material('dev/dev_water2')[0]),
            'glass': lambda: Image.new('RGBA', (4, 4), (255, 255, 255, 96)),
            'leaf:frond': lambda: leaf_texture('frond'),
            'leaf:cluster': lambda: leaf_texture('cluster'),
            'paint:police': police_paint,
        }

    def texture(self, key, opaque):
        cache_key = (key, opaque)
        if cache_key not in self.textures:
            image = self.generated[key]() if key in self.generated else self.assets.material(key)[0]
            image = fit(image, 256 if key.startswith('models/') else TEXTURE_CAP)
            image = image.convert('RGB') if opaque else image
            self.textures[cache_key] = self.g.texture(image, self.repeat, key, jpeg=opaque)
        return self.textures[cache_key]

    def material(self, key, alpha='OPAQUE', double=False, lightmapped=False, water=False, decal=False,
                 skybox=False):
        ident = (key, alpha, double, lightmapped, water, decal, skybox)
        if ident not in self.materials:
            extras = {'source': True, 'lightmapped': lightmapped, 'fullbright': False}
            if skybox:
                extras['skybox'] = True
            if water:
                extras['water'] = True
            if decal:
                extras['decal'] = True
            if self.haze:
                extras['haze'], extras['hazeColor'] = self.haze
            m = {'name': f'{key}#{len(self.materials)}',
                 'pbrMetallicRoughness': {'baseColorTexture': {'index': self.texture(key, alpha == 'OPAQUE' or water)},
                                          'metallicFactor': 0},
                 'extras': extras}
            if alpha != 'OPAQUE':
                m['alphaMode'] = alpha
            if double:
                m['doubleSided'] = True
            self.materials[ident] = self.g._add('materials', m)
        return self.materials[ident]

    def add(self, node, material, pos, uv, tris, uv1=None, colour=None):
        """Append indexed triangles to the primitive (node, material). pos: game units."""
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

    def brush_solid(self, i, origin):
        first, count, _ = self.brushes[i]
        ps, lo, hi = [], [-1e9] * 3, [1e9] * 3
        for planenum, _, _, _ in self.sides[first:first + count]:
            nx, ny, nz, dist, _ = self.planes[planenum]
            dist += nx * origin[0] + ny * origin[1] + nz * origin[2]
            n = [float(v) for v in up((nx, ny, nz))]
            ps.append([round(v, 5) + 0 for v in n] + [round(dist, 3)])
            for a in range(3):
                if abs(n[a]) > 0.99999:
                    if n[a] > 0:
                        hi[a] = min(hi[a], dist)
                    else:
                        lo[a] = max(lo[a], -dist)
        return {'p': ps, 'a': lo, 'b': hi}

    def solids_of(self, model, origin):
        return [self.brush_solid(i, origin) for i in self.brush_indices(model) if self.brushes[i][2] & BLOCKS]

    def static_props(self):
        game = self.lump(35)
        out = []
        for k in range(struct.unpack_from('<i', game, 0)[0]):
            gid, _, _, ofs, ln = struct.unpack_from('<4sHHii', game, 4 + k * 16)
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
                kind, _, _, solid = struct.unpack_from('<3HB', b, at + 24)
                out.append({'model': names[kind], 'origin': values[:3], 'angles': values[3:], 'solid': solid != 0,
                            'index': i, 'scale': 1.0, 'kind': 'static'})
        return out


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


def face_uv(ring, ti, texdata):
    """Texture coordinates of a face's corners: the texture vectors over the material's size in the map."""
    uv = np.stack([ring @ np.array(ti[0:3]) + ti[3], ring @ np.array(ti[4:7]) + ti[7]], 1) / np.array(texdata[4:6])
    return uv - np.floor(uv.min(0))


def add_faces(scene, atlas, bsp, model, node, origin):
    missing = set()
    for f in bsp.model_faces(model):
        ti = bsp.texinfo[f[5]]
        source = bsp.texname(f[5])
        if ti[16] & SKY_FLAGS or source.lower() in ('tools/toolsskybox', 'tools/toolsskybox2d'):
            # not drawn, but it hides whatever lies behind (other rooms of the map): the sky shows there
            ring = bsp.ring(f)[::-1]
            tris = [(0, i, i + 1) for i in range(1, len(ring) - 1)]
            scene.add(node, scene.material('flat', skybox=True), up(ring + origin), np.zeros((len(ring), 2)), tris)
            continue
        if ti[16] & HIDDEN_FLAGS or source.lower().startswith('tools/'):
            continue
        name = clean_material(source)
        water = name.startswith('dev/dev_water')
        if water:
            name = 'dev/dev_water2'                   # the one beneath has only a flat placeholder
        try:
            image, vmt = scene.assets.material(name)
        except KeyError:
            missing.add(name)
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
        mode = 'BLEND' if water else alpha_mode(vmt, image)
        material = scene.material('water' if water else name, mode, truthy(vmt, 'nocull'), lightmapped=True,
                                  water=water, decal=truthy(vmt, 'decal'))
        tris = [(0, i, i + 1) for i in range(1, len(ring) - 1)]
        scene.add(node, material, up(ring + origin), uv, tris, uv1=uv1)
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
    if checksum != mdl.checksum & 0xffffffff:         # baked for the original model, we have a substitute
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


# ================================================================ how model materials look
def flat(r, g, b):
    return ('flat', (r, g, b))


def tex(name, r=255, g=255, b=255):
    return ('tex', name, (r, g, b))


def plan(name, r=255, g=255, b=255):
    """A map texture laid flat over the model's two largest dimensions."""
    return ('plan', name, (r, g, b))


def glow(r, g, b):
    return ('glow', (r, g, b))


def leaves(key, r=255, g=255, b=255):
    return ('leaf', key, (r, g, b))


DARK_WOOD, WARM_WOOD, PLANKS = 'de_chateau/woodm', 'wood/floor03cheap', 'wood/milwall016'
METAL, STEEL = 'metal/metalwall045a', 'metal/freezerwall01'
NEEDLES = 'models/cloud/xmastree/leaf'
BARK = tex(PLANKS, 170, 150, 130)
FERN, CLUMP = leaves('leaf:frond'), leaves('leaf:cluster')
WHITE = flat(255, 255, 255)

# material name (last part, lower case) -> look
LOOKS = {
    'banyan03': BARK, 'urban_tree04_branches': leaves(NEEDLES),
    'mall_trees_branches01': FERN, 'mall_trees_barks01': BARK,
    'urban_trees_branches03_hedges': leaves('leaf:cluster', 200, 225, 190), 'urban_trees_branches03_small': CLUMP,
    'urban_trees_barks01_still': BARK, 'urban_trees_barks01_medium': BARK,
    'chair_office2': flat(62, 52, 46), 'de_house_table01': tex(WARM_WOOD), 'washer_box': flat(170, 134, 90),
    'camera': flat(62, 64, 68), 'consolepanelloadingbay': tex(METAL, 220, 225, 200),
    'ladderaluminium': flat(172, 176, 180), 'ladderrung': flat(112, 96, 80), 'wood_pallet_01': tex(PLANKS),
    'moneywrap': flat(150, 160, 142), 'moneywrap02': flat(138, 148, 134), 'moneytop': flat(118, 140, 96),
    'moneyshort': flat(108, 132, 90), 'moneylong': flat(100, 124, 86), 'warehouseskylight': tex(METAL),
    'bookcase_large': tex(DARK_WOOD), 'bookcase_small': tex(DARK_WOOD), 'winerack_large': tex('cs_havana/woodm'),
    'winerack_small': tex('cs_havana/woodm'), 'bar01': tex(WARM_WOOD, 190, 170, 160), 'logpile': BARK,
    'shelves_wood': tex('cs_italy/pwood1', 235, 205, 170), 'chair_office': flat(66, 66, 72),
    'light_inset': glow(255, 248, 232), 'light_security2': glow(255, 240, 210), 'light_security': flat(92, 94, 98),
    'plant01': flat(150, 92, 66), 'sofa': flat(62, 68, 88), 'table_meeting': tex(DARK_WOOD, 255, 230, 215),
    'table_drafting': tex(WARM_WOOD), 'tv_monitor01': flat(40, 42, 46), 'gasmeters001a': flat(128, 128, 120),
    'cagebulb01': glow(255, 222, 160), 'oil_drum001a': tex(METAL, 200, 120, 85),
    'doormainmetal01': plan('metal/door01'), 'doorknobround': flat(160, 148, 112), 'booth': flat(124, 34, 30),
    'booth_table': tex(WARM_WOOD), 'firepipe02': flat(156, 40, 30), 'fountain_drinks': tex(STEEL),
    'police_barrier001': flat(46, 70, 132), 'warehouse_shelves': tex(METAL, 150, 175, 215),
    'bathtub01': flat(222, 220, 214), 'bbq_grill': flat(42, 42, 44), 'woodfurniture01': tex(DARK_WOOD),
    'bucket_tools': flat(112, 114, 118), 'chair_cafeteria': flat(162, 96, 52), 'chairlobby01': flat(74, 94, 84),
    'clipboardholder01': flat(150, 118, 80), 'furniture_wood01': tex(DARK_WOOD), 'furniture_wood02': tex(WARM_WOOD),
    'copymachine01': flat(198, 194, 180), 'corkboardverticle01': flat(170, 130, 82), 'desk_metal': flat(122, 130, 124),
    'file_cabinet1': tex('de_burger/bank_lockers'), 'lightbulb01a': glow(255, 230, 175),
    'painting_landscape_a': plan('cs_italy/framed01sn'), 'poster_backing': flat(80, 60, 40),
    'paper_tray': flat(62, 62, 66), 'styrofoam_cups': flat(232, 230, 224), 'bathroom_set': flat(226, 226, 220),
    'phone_motel_new_color': flat(48, 46, 46), 'refrigerator02': flat(214, 214, 208),
    'shelvingstore_grocery01': flat(172, 174, 172), 'sink_industrial01': tex(STEEL),
    'sinkkitchen01a': tex(STEEL), 'sofa01': flat(112, 74, 52), 'kitchen_props_industrial01': tex(STEEL),
    'table_picnic': tex(PLANKS), 'toilet': flat(226, 226, 222), 'toiletpaperdispenser_residential': flat(196, 196, 196),
    'trashcankitchen01': flat(150, 152, 156), 'vcr_new_color': flat(38, 38, 40), 'waterheater': flat(200, 198, 190),
    'mall_bench': tex(WARM_WOOD), 'mill_railing': flat(56, 52, 48), 'desks_01': tex(WARM_WOOD, 255, 240, 225),
    'office_props': flat(146, 142, 126), 'acvent03': tex(METAL), 'airport_monitors': flat(40, 44, 52),
    'grocerystorechiller01': flat(198, 202, 206), 'guncabinet01_main': tex(DARK_WOOD),
    'hotel_light002': glow(255, 236, 200), 'hotel_mirror001': flat(158, 176, 188), 'hotel_chair001': flat(122, 52, 44),
    'ornate_fence_a': flat(34, 34, 38), 'patio_umbrella': flat(152, 44, 38), 'patio_table2': flat(64, 68, 64),
    'pillar_cap_a': tex('concrete/hr_c/hr_conc_f', 225, 220, 205), 'wood_fence002': tex(PLANKS),
    'car_glass': ('glass', (70, 90, 105)), 'pickup_trucks_glass': ('glass', (70, 90, 105)),
    'trailer002a_01': tex(METAL, 220, 220, 210), 'borealis_vent001': tex('metal/metalvent001a'),
    'playground_slide': flat(178, 48, 38), 'playground_structure': flat(66, 116, 76),
    'playground_swingset02': flat(62, 94, 160), 'water_cooler': flat(202, 206, 212),
}
CARS = {'car_nuke': (186, 182, 168), 'truck_nuke': (164, 130, 58), 'forklift_new': (198, 150, 30),
        'pickup_trucks': (118, 44, 36), '4carz1024': (62, 84, 122), 'police_car_lights_on': None}
BOOKS = [(132, 40, 34), (38, 66, 108), (44, 92, 60), (168, 132, 60), (90, 58, 40), (188, 180, 162), (50, 48, 52),
         (120, 76, 110)]
# models made of leaf cards and solid wood in one material: material -> (cards, the rest)
MIXED = {'tree_large': (CLUMP, BARK), 'mall_trees_branches02': (CLUMP, BARK),
         'urban_trees_branches03_medium': (CLUMP, BARK), 'mall_trees_branches03': (FERN, flat(84, 96, 48))}


def components(pos, tris):
    """Connected parts of a mesh (corners at the same place count as one): [(triangle ids, open edge ratio)]."""
    _, weld = np.unique(np.round(pos, 2), axis=0, return_inverse=True)
    weld = weld.reshape(-1)
    parent = list(range(int(weld.max()) + 1))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    welded = weld[tris]
    for a, b, c in welded.tolist():
        ra = find(a)
        parent[find(b)] = ra
        parent[find(c)] = ra
    label = np.array([find(t[0]) for t in welded.tolist()])
    out = []
    for value in np.unique(label):
        ids = np.nonzero(label == value)[0]
        t = welded[ids]
        edges = np.sort(np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]), 1)
        counts = np.unique(edges, axis=0, return_counts=True)[1]
        out.append((ids, (counts == 1).sum() / len(ids)))
    return out


def card_uv(pos, tris, parts, floor_z):
    """One whole foliage picture per card: v along the card (tip away from the plant), u across it."""
    uv = np.zeros((len(pos), 2))
    root = np.array([0.0, 0.0, floor_z])
    for ids in parts:
        used = np.unique(tris[ids])
        p = pos[used] - pos[used].mean(0)
        axes = np.linalg.svd(p, full_matrices=False)[2]
        along, across = axes[0], axes[1] if len(axes) > 1 else axes[0]
        if along @ (pos[used].mean(0) - root) < 0:
            along = -along
        a, b = p @ along, p @ across
        uv[used, 0] = (b - b.min()) / max(np.ptp(b), 1e-6)
        uv[used, 1] = 1 - (a - a.min()) / max(np.ptp(a), 1e-6)
    return uv


def planar_uv(pos):
    lo, hi = pos.min(0), pos.max(0)
    thin = int(np.argmin(hi - lo))
    u, v = {0: (1, 2), 1: (0, 2), 2: (0, 1)}[thin]
    size = np.maximum(hi - lo, 1e-6)
    return np.stack([(pos[:, u] - lo[u]) / size[u], 1 - (pos[:, v] - lo[v]) / size[v]], 1)


def wheels(pos, tris):
    """(tyre, hub) triangle masks of a vehicle. Its wheels are parts of their own, round seen from the side."""
    length = 0 if np.ptp(pos[:, 0]) >= np.ptp(pos[:, 1]) else 1
    floor = pos[:, 2].min()
    tyre, hub = np.zeros(len(tris), bool), np.zeros(len(tris), bool)
    round_parts = []
    for ids, _ in components(pos, tris):
        p = pos[np.unique(tris[ids])]
        lo, hi = p.min(0), p.max(0)
        size = hi - lo
        across = (size[length] + size[2]) / 2
        if across >= 14 and abs(size[length] - size[2]) < 0.2 * across and size[1 - length] < 0.75 * across:
            round_parts.append((ids, (lo + hi) / 2, lo[2] < floor + 5))
    axles = [centre for _, centre, down in round_parts if down]
    for ids, centre, down in round_parts:
        if down:
            tyre[ids] = True
        elif any(abs(centre[length] - a[length]) < 4 and abs(centre[2] - a[2]) < 4 for a in axles):
            hub[ids] = True
    return tyre, hub


def paint(model, material, pos, uv, tris):
    """[(triangle ids, look, uv array, per-vertex rgb array or None)] for one mesh of a model."""
    key = material.replace('\\', '/').rsplit('/', 1)[-1].lower()
    every = np.arange(len(tris))
    mid = pos[tris].mean(1)

    def groups(*pairs):
        out = []
        for mask, look in pairs:
            ids = every[mask]
            if not len(ids):
                continue
            coords = uv
            if look[0] == 'leaf':
                coords = card_uv(pos, tris, [ids[i] for i, _ in components(pos, tris[ids])], pos[:, 2].min())
            elif look[0] == 'plan':
                coords = planar_uv(pos)
            out.append((ids, look, coords, None))
        return out

    def split(mask, yes, no):
        return groups((mask, yes), (~mask, no))

    def coloured(colour):
        return [(every, WHITE, uv, colour)]

    def by_part(pick):
        colour = np.zeros((len(pos), 3))
        for i, (ids, _) in enumerate(components(pos, tris)):
            colour[np.unique(tris[ids])] = pick(i, ids)
        return coloured(colour)

    if key in CARS and model.endswith('_glass.mdl'):  # the windows share the body's material
        return groups((every, ('glass', (70, 90, 105))))
    if key in CARS:
        tyre, hub = wheels(pos, tris)
        body = ~tyre & ~hub
        wheel_looks = groups((tyre, flat(28, 28, 30)), (hub, flat(128, 130, 134)))
        if key == 'police_car_lights_on':             # black and white, from a texture laid over its side
            side = np.stack([(pos[:, 1] + 128) / 256, 1 - pos[:, 2] / 128], 1)
            return wheel_looks + [(every[body], tex('paint:police'), side, None)]
        return wheel_looks + groups((body, flat(*CARS[key])))
    if key == 'police_car3':                          # the light bar
        return split(mid[:, 0] < 0, glow(210, 30, 30), glow(30, 60, 210))
    if key in MIXED:
        card = np.zeros(len(tris), bool)
        for ids, openness in components(pos, tris):
            card[ids] = openness > 0.4                # tree_large's big leaf grids are at 0.5, twigs below 0.2
        if not card.any():
            card[:] = True
        return split(card, *MIXED[key])
    if key in ('plant02', 'plant01a'):                # leaves modelled as solid shapes
        rng = np.random.default_rng(5)

        def pick(_, ids):
            used = np.unique(tris[ids])
            size = np.ptp(pos[used], axis=0)
            if key == 'plant01a' and pos[used, 2].max() < 34 and abs(size[0] - size[1]) < 4 and size[0] > 12:
                return np.array((150, 92, 66))        # the pot
            return np.array((66, 108, 44)) * rng.uniform(0.75, 1.25)
        return by_part(pick)
    if key == 'books':
        return by_part(lambda i, ids: BOOKS[(i * 3 + len(ids)) % len(BOOKS)])
    if key == 'clothing_pile2':
        return by_part(lambda i, ids: BOOKS[(i * 5 + 1) % len(BOOKS)])
    if key == 'lights_interior':                      # a lamp hanging from a rod: lit shade, dark fitting
        return split(mid[:, 2] < pos[:, 2].min() + 12, glow(255, 226, 170), flat(58, 54, 50))
    if key == 'sconce02a':
        return split(mid[:, 2] > pos[:, 2].min() + 0.45 * np.ptp(pos[:, 2]), glow(255, 214, 150), flat(128, 100, 62))
    if key == 'furniture_lamp_stool01a':
        return split(mid[:, 2] > pos[:, 2].max() - 15, glow(255, 214, 150), flat(128, 100, 62))
    if key == 'bed':
        return split(mid[:, 2] - pos[:, 2].min() > 20, flat(188, 190, 200), tex(DARK_WOOD))
    if model.endswith('concept/modern_chair.mdl'):    # upholstered seat and back on a dark wooden frame
        return split(mid[:, 2] > 17, flat(112, 40, 40), tex(DARK_WOOD))
    return groups((every, LOOKS.get(key, flat(140, 134, 126))))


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


def convex_brush(points, tris):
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
    return {'p': planes, 'a': [round(float(v), 3) for v in lo], 'b': [round(float(v), 3) for v in hi]}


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
NON_SOLID_WITHOUT_PHY = ('props_foliage/', 'light', 'clothing_pile')
# substitutes much larger than what they stand in for: (width, height) in units to squeeze them into
FIT = {'models/cloud/kn_xmastree.mdl': (100.0, 130.0)}


class Models:
    def __init__(self, root):
        self.root, self.cache = root, {}

    def get(self, name):
        if name not in self.cache:
            path = os.path.join(self.root, 'models', *name.replace('\\', '/').lower().split('/')[1:])
            parts = srcmodel.load(path)
            pos = np.concatenate([p[1] for p in parts])
            hulls = []
            if os.path.exists(path[:-4] + '.phy'):
                with open(path[:-4] + '.phy', 'rb') as f:
                    hulls = phy_convexes(f.read())
            self.cache[name] = {'path': path, 'parts': parts, 'lo': pos.min(0), 'hi': pos.max(0), 'hulls': hulls}
        return self.cache[name]


def entity_props(entities):
    out = []
    for e in entities:
        cls, model = e.get('classname', ''), e.get('model', '')
        if not cls.startswith('prop_') or cls == 'prop_door_rotating' or not model.endswith('.mdl') or 'origin' not in e:
            continue
        out.append({'model': model, 'origin': vec(e['origin']), 'angles': vec(e.get('angles', '0 0 0')),
                    'scale': float(e.get('modelscale', 1) or 1), 'kind': cls, 'index': None,
                    'flags': int(e.get('spawnflags', 0) or 0), 'solid': e.get('solid', '6') != '0',
                    'tint': [v / 255 for v in vec(e.get('rendercolor', '255 255 255'))]})
    return out


def prop_solids(prop, model, matrix, origin):
    """The brushes of a placed model, or [] where players pass through it."""
    if not prop['solid']:
        return []
    name = prop['model'].lower()
    if prop['kind'].startswith('prop_physics'):
        debris = prop['flags'] & 4
        loose_and_small = not prop['flags'] & 8 and (model['hi'] - model['lo']).max() < 24
        if debris or loose_and_small:                 # cups, paper and the like are kicked aside
            return []

    def place(points):
        return up(points @ matrix.T + origin)

    if name in FIT:                                   # the tree: a post where its trunk and lower boughs are
        base = origin[2] + model['lo'][2] * matrix[2, 2]
        height = (model['hi'][2] - model['lo'][2]) * matrix[2, 2]
        post = box_corners((origin[0] - 20, origin[1] - 20, base), (origin[0] + 20, origin[1] + 20, base + height))
        return [convex_brush(up(post), BOX_TRIS)]
    if model['hulls']:
        return [convex_brush(place(points), tris) for points, tris in model['hulls']]
    if any(word in name for word in NON_SOLID_WITHOUT_PHY):
        return []
    return [convex_brush(place(box_corners(model['lo'], model['hi'])), BOX_TRIS)]


def fit_scale(prop, model, world_solids):
    """(3x3 matrix, origin) placing a model; oversized substitutes are squeezed under the ceiling."""
    origin = np.array(prop['origin'], float)
    matrix = angle_matrix(*prop['angles']) * prop['scale']
    want = FIT.get(prop['model'].lower())
    if want:
        probe = up(origin + [0, 0, 8])
        floor = probe[1] - ray_brushes(world_solids, probe, (0, -1, 0))
        ceiling = probe[1] + ray_brushes(world_solids, probe, (0, 1, 0))
        size = model['hi'] - model['lo']
        height = min(want[1], ceiling - floor - 4)
        matrix = matrix @ np.diag([want[0] / size[:2].max()] * 2 + [height / size[2]])
        origin[2] = floor - model['lo'][2] * matrix[2, 2]
    return matrix, origin


def place_prop(scene, node, bsp, light, prop, model, matrix, origin):
    parts = model['parts']
    baked, mean = vertex_light(bsp, prop, model['path'], parts) if prop['kind'] == 'static' else (None, None)
    normal_matrix = np.linalg.inv(matrix).T
    centre = matrix @ ((model['lo'] + model['hi']) / 2) + origin
    tint = np.array(prop.get('tint', (1, 1, 1)), float)
    for k, (material, pos, normals, uv, tris) in enumerate(parts):
        pos, uv = pos.astype(float), uv.astype(float)
        world = pos @ matrix.T + origin
        n = normals.astype(float) @ normal_matrix.T
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)
        if baked is not None:
            lit = baked[k]
        elif mean is not None:
            lit = mean * (0.8 + 0.3 * np.maximum(n[:, 2:3], 0))
        else:
            lit = light.at(centre, n)
        for ids, look, coords, own in paint(prop['model'].lower(), material, pos, uv, tris):
            used, inverse = np.unique(tris[ids], return_inverse=True)
            kind, alpha, double = look[0], 'OPAQUE', False
            if kind in ('flat', 'glow'):
                key, albedo = 'flat', look[1]
            elif kind == 'glass':
                key, albedo, alpha, double = 'glass', look[1], 'BLEND', True
            else:
                key, albedo = look[1], look[2]
                if kind == 'leaf':
                    alpha, double = 'MASK', True
            base = own[used] if own is not None else np.tile(albedo, (len(used), 1))
            base = base / 255.0 * tint
            # a glowing part keeps its own colour whatever the light around, a little brighter underneath
            colour = base * (0.53 - 0.08 * n[used, 2:3] if kind == 'glow' else lit[used])
            where = coords[used]
            if key == 'flat':
                where, colour = box_uv(world[used], n[used]), colour / GRAIN
            scene.add(node, scene.material(key, alpha, double), up(world[used]), where,
                      inverse.reshape(-1, 3), colour=colour)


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


def place_door(scene, node, light, entity, model):
    """A prop_door_rotating: its mesh in a node of its own, and the panel as the door's brush."""
    origin = np.array(vec(entity['origin']))
    matrix = angle_matrix(*vec(entity.get('angles', '0 0 0'))) @ pose_turn(model)
    for material, pos, normals, uv, tris in model['parts']:
        pos, uv = pos.astype(float), uv.astype(float)
        world = pos @ matrix.T + origin
        n = normals.astype(float) @ matrix.T
        front = n @ matrix[:, 1] >= 0                 # each side is lit by the room it faces
        lit = np.zeros_like(pos)
        for side, sign in ((front, 1), (~front, -1)):
            if side.any():
                lit[side] = light.at(origin + matrix @ np.array([24.0, 16.0 * sign, 0.0]), n[side])
        for ids, look, coords, _ in paint(entity['model'].lower(), material, pos, uv, tris):
            used, inverse = np.unique(tris[ids], return_inverse=True)
            key, albedo = (look[1], look[2]) if look[0] in ('tex', 'plan') else ('flat', look[1])
            scene.add(node, scene.material(key), up(world[used]), coords[used], inverse.reshape(-1, 3),
                      colour=np.array(albedo) / 255.0 * lit[used])
    lo, hi = model['lo'].copy(), model['hi'].copy()
    lo[1], hi[1] = -1.5, 1.5                          # the panel without its knobs
    corners = up(box_corners(lo, hi) @ matrix.T + origin)
    a, b = corners.min(0), corners.max(0)
    return {'solids': [convex_brush(corners, BOX_TRIS)], 'centre': [round(float(v), 2) + 0 for v in (a + b) / 2],
            'size': [round(float(v), 2) + 0 for v in b - a], 'seekerGate': False, 'breakable': False}


def spawn(e):
    return {'pos': [round(float(v), 2) for v in up(vec(e['origin']))], 'yaw': vec(e.get('angles', '0 0 0'))[1] - 90}


# ================================================================ the sky
# the four side faces of a panorama, in the order one meets them turning right from +Z: (forward, right)
SKY_SIDES = (((0, 0, 1), (-1, 0, 0)), ((-1, 0, 0), (0, 0, -1)), ((0, 0, -1), (1, 0, 0)), ((1, 0, 0), (0, 0, 1)))


def _bilinear(image, x, y, wrap=False):
    """image[y, x] at fractional positions (pixel centres at .5)."""
    h, w = image.shape[:2]
    x, y = x - 0.5, np.clip(y - 0.5, 0, h - 1)
    x = x % w if wrap else np.clip(x, 0, w - 1)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = (x - x0)[..., None], (y - y0)[..., None]
    x1 = (x0 + 1) % w if wrap else np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    return ((image[y0, x0] * (1 - fx) + image[y0, x1] * fx) * (1 - fy)
            + (image[y1, x0] * (1 - fx) + image[y1, x1] * fx) * fy)


def sky_faces(panorama, size=512):
    """The four side faces of an equirectangular image (three.js's mapping), in SKY_SIDES order."""
    src = np.asarray(panorama.convert('RGB'), float)
    h, w = src.shape[:2]
    s, t = np.meshgrid(*[(np.arange(size) + 0.5) / size * 2 - 1] * 2)
    faces = []
    for forward, right in SKY_SIDES:
        d = np.array(forward, float) + s[..., None] * np.array(right, float) - t[..., None] * np.array((0, 1.0, 0))
        u = np.arctan2(d[..., 2], d[..., 0]) / (2 * math.pi) + 0.5
        v = np.arcsin(d[..., 1] / np.linalg.norm(d, axis=-1)) / math.pi + 0.5
        face = _bilinear(src, u * w, (1 - v) * h, wrap=True)
        # the outermost texels have their neighbours bled into them
        faces.append(np.pad(face[3:-3, 3:-3], ((3, 3), (3, 3), (0, 0)), mode='edge'))
    return faces


def arrange_sky(faces):
    """(order, quarter turns) putting the faces upright and in an order whose edges meet. A face is upright when
    its plain half (nothing but haze) is at the bottom: the sky boxes of this game only paint the upper half."""
    def plain(face):
        half = face[face.shape[0] * 3 // 4:, :]
        return half.std(axis=(0, 1)).sum()
    turns = [min(range(4), key=lambda k: (round(float(plain(np.rot90(f, k))), 0), k)) for f in faces]
    upright = [np.rot90(f, k) for f, k in zip(faces, turns)]

    def seam(order):
        return sum(np.abs(upright[a][8:-8, -3:].mean(1) - upright[b][8:-8, :3].mean(1)).mean()
                   for a, b in zip(order, order[1:] + order[:1]))
    order = min(([0, *p] for p in itertools.permutations([1, 2, 3])), key=lambda o: round(float(seam(o)), 1))
    return order, turns


def repair_sky(panorama, sun=None, width=2048):
    """The panorama with its side faces upright and matching, and the sun where the map's light comes from.
    sun: a direction in game coordinates."""
    faces = sky_faces(panorama)
    order, turns = arrange_sky(faces)
    faces = [np.rot90(faces[i], turns[i]) for i in order]
    size = faces[0].shape[0]
    height = width // 2
    u = (np.arange(width) + 0.5) / width
    v = 1 - (np.arange(height) + 0.5) / height
    lon, lat = np.meshgrid((u - 0.5) * 2 * math.pi, (v - 0.5) * math.pi)
    d = np.stack([np.cos(lat) * np.cos(lon), np.sin(lat), np.cos(lat) * np.sin(lon)], -1)
    haze = np.mean([f[-size // 8:].mean(axis=(0, 1)) for f in faces], axis=0)
    zenith = np.mean([f[:4].mean(axis=(0, 1)) for f in faces], axis=0) * (0.88, 0.93, 0.98)
    out = np.empty((height, width, 3))
    out[:] = haze

    # the sides, and above them a plain dome whose lowest colour is the sides' top row
    depth = np.stack([d @ np.array(f, float) for f, _ in SKY_SIDES], -1)
    side = depth.argmax(-1)
    for k, (forward, right) in enumerate(SKY_SIDES):
        here = side == k
        z = depth[..., k][here]
        s = (d[here] @ np.array(right, float)) / z
        t = -d[here][:, 1] / z
        x = (s + 1) / 2 * size
        colour = _bilinear(faces[k], x[None], ((np.clip(t, -1, 1) + 1) / 2 * size)[None])[0]
        above = t < -1
        if above.any():
            edge = _bilinear(faces[k], x[None], np.full((1, len(x)), 1.5))[0]
            rise = np.clip((lat[here] - np.arctan(1 / np.sqrt(1 + s * s))) / 0.6, 0, 1)
            rise = (rise * rise * (3 - 2 * rise))[:, None]
            colour[above] = (edge * (1 - rise) + zenith * rise)[above]
        colour[t > 1] = haze
        out[here] = colour

    if sun is not None:
        sun = np.asarray(sun, float) / np.linalg.norm(sun)
        angle = np.degrees(np.arccos(np.clip(d @ sun, -1, 1)))
        glow = np.exp(-(angle / 4.0) ** 2) * 0.55 + np.exp(-(angle / 14.0) ** 2) * 0.18
        out += (np.array((255, 246, 222)) - out) * glow[..., None]
        out += (np.array((255, 253, 244)) - out) * np.clip((1.5 - angle) / 0.3, 0, 1)[..., None]
    return Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8), 'RGB')


def sun_direction(entities):
    """Where the light_environment's light comes from (game coordinates), or None."""
    e = next((e for e in entities if e.get('classname') == 'light_environment'), None)
    if not e:
        return None
    yaw = math.radians(vec(e.get('angles', '0 0 0'))[1])
    pitch = math.radians(float(e.get('pitch', 0) or 0))           # negative: the light goes down
    return up((-math.cos(pitch) * math.cos(yaw), -math.cos(pitch) * math.sin(yaw), -math.sin(pitch)))


# ================================================================ main
def convert(src, name, web=WEB, assets_dir=ASSETS):
    bsp = Bsp(src)
    ents = bsp.entities
    assets = Assets(assets_dir, bsp.pak)
    fog = next((e for e in ents if e.get('classname') == 'env_fog_controller' and e.get('fogenable') == '1'), None)
    haze = fog and ([round(float(fog['fogstart']) * UNIT, 2), round(float(fog['fogend']) * UNIT, 2),
                     float(fog.get('fogmaxdensity', 1))], [round(v / 255, 4) for v in vec(fog['fogcolor'])])
    scene = Scene(assets, haze)
    atlas = Atlas()

    missing = add_faces(scene, atlas, bsp, 0, 'world', (0, 0, 0))
    solids = bsp.solids_of(0, (0, 0, 0))

    doors, teleports = [], []
    targets = {e['targetname']: e for e in ents
               if e.get('classname') == 'info_teleport_destination' and 'targetname' in e}
    for e in ents:
        cls, model = e.get('classname'), e.get('model', '')
        if not model.startswith('*'):
            continue
        m = int(model[1:])
        origin = vec(e.get('origin', '0 0 0'))
        lo, hi = bsp.models[m][0:3], bsp.models[m][3:6]
        if cls in DOORS:
            node = f'door{len(doors)}'
            missing |= add_faces(scene, atlas, bsp, m, node, origin)
            scene.extras[node] = {'door': len(doors)}
            centre = up([(lo[k] + hi[k]) / 2 + origin[k] for k in range(3)])
            doors.append({'solids': bsp.solids_of(m, origin), 'centre': centre.tolist(),
                          'size': [hi[0] - lo[0], hi[2] - lo[2], hi[1] - lo[1]],
                          'seekerGate': e.get('targetname') == 'PorteT', 'breakable': cls == 'func_breakable'})
        elif cls == 'trigger_teleport':
            dest = targets.get(e.get('target'))
            if not dest:
                continue
            a = up([lo[0] + origin[0], hi[1] + origin[1], lo[2] + origin[2]])
            b = up([hi[0] + origin[0], lo[1] + origin[1], hi[2] + origin[2]])
            teleports.append({'a': a.tolist(), 'b': b.tolist(), 'to': up(vec(dest['origin'])).tolist(),
                              'yaw': vec(dest.get('angles', '0 0 0'))[1] - 90})
        elif cls in ('func_illusionary', 'func_button', 'func_brush', 'func_wall'):
            missing |= add_faces(scene, atlas, bsp, m, 'world', origin)
            if cls != 'func_illusionary':
                solids += bsp.solids_of(m, origin)
    if missing:
        raise SystemExit('no texture for: ' + ', '.join(sorted(missing)))

    light = Light(bsp)
    models = Models(assets_dir)
    world_solids = list(solids)
    props = bsp.static_props() + entity_props(ents)
    prop_boxes, unsolid = [], 0
    for prop in props:
        model = models.get(prop['model'])
        matrix, origin = fit_scale(prop, model, world_solids)
        cell = (int(origin[0] // CHUNK), int(origin[1] // CHUNK))
        place_prop(scene, f'props_{cell[0]}_{cell[1]}', bsp, light, prop, model, matrix, origin)
        brushes = prop_solids(prop, model, matrix, origin)
        unsolid += not brushes
        prop_boxes += [(prop['model'], b) for b in brushes]

    prop_doors = [e for e in ents if e.get('classname') == 'prop_door_rotating']
    for e in prop_doors:
        node = f'door{len(doors)}'
        scene.extras[node] = {'door': len(doors)}
        doors.append(place_door(scene, node, light, e, models.get(e['model'])))

    hiders = [spawn(e) for e in ents if e.get('classname') == 'info_player_counterterrorist']
    seekers = [spawn(e) for e in ents if e.get('classname') == 'info_player_terrorist']
    for s in hiders + seekers:
        x, y, z = s['pos']
        for model, brush in prop_boxes:
            if overlaps(brush, (x - 16, y + 2, z - 16), (x + 16, y + 72, z + 16)):
                print(f'warning: spawn {s["pos"]} is inside {model}')
    solids += [b for _, b in prop_boxes]

    for folder in ('maps', 'data', 'arenas'):
        os.makedirs(os.path.join(web, folder), exist_ok=True)
    with Image.open(os.path.join(assets_dir, 'extras', 'sky', 'panorama.png')) as sky:
        repair_sky(sky, sun_direction(ents)).save(os.path.join(web, 'maps', name + '_sky.jpg'), 'JPEG', quality=92)

    lo, hi = bsp.models[0][0:3], bsp.models[0][3:6]
    box = {'a': [lo[0] - 64, lo[2] - 64, -hi[1] - 64], 'b': [hi[0] + 64, hi[2] + 64, -lo[1] + 64]}
    data = {'solids': solids, 'stand': [], 'duck': [], 'box': box, 'ladders': [], 'changes': [], 'landmarks': {},
            'spawns': [], 'sky': '#8fb4d9', 'sky_image': f'maps/{name}_sky.jpg', 'doors': doors,
            'teleports': teleports, 'seekerSpawns': seekers}
    scene.write(os.path.join(web, 'maps', name + '.glb'), atlas.pixels)
    with open(os.path.join(web, 'data', name + '.json'), 'w') as f:
        json.dump(data, f, separators=(',', ':'))
    with open(os.path.join(web, 'arenas', name + '.json'), 'w') as f:
        json.dump({'maps': {name: [0, 0, 0]}, 'doorways': [], 'spawns': hiders}, f, indent=1)

    triangles = sum(len(i) for prims in scene.nodes.values() for p in prims.values() for i in p['idx']) // 3
    calls = sum(len(prims) for prims in scene.nodes.values())
    size = os.path.getsize(os.path.join(web, 'maps', name + '.glb'))
    print(f'{name}: {len(props)} props ({unsolid} walk-through), {len(doors)} doors ({len(prop_doors)} model doors), '
          f'{len(solids)} solids ({len(prop_boxes)} from props), {len(teleports)} teleports, '
          f'{len(hiders)} hider + {len(seekers)} seeker spawns')
    print(f'{triangles} triangles, {calls} primitives, {len(scene.materials)} materials, '
          f'{len(scene.textures)} textures, glb {size / 1e6:.1f} MB, lightmap rows {atlas.cursor[1] + atlas.cursor[2]}')


if __name__ == '__main__':
    convert(sys.argv[1], sys.argv[2])
