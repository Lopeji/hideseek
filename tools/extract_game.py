"""Copy the CS:GO files this game uses into the repo, at game/csgo/<original path>, with what they depend on.

usage: python tools/extract_game.py [csgo folder]
       default csgo folder: $CSGO_DIR, else D:/SteamLibrary/steamapps/common/csgo legacy/csgo

What to copy is listed in game/manifest.txt, one entry a line ('#' starts a comment):
    maps/seek_house.bsp                      a file (a .bsp also brings its brush materials, sky, props, sounds)
    models/weapons/v_eq_taser.mdl            a model, with .vvd .dx90.vtx .phy .ani, $includemodels, materials
    materials/x/y.vmt                        a material, with every texture and included material it names
    sound/weapons/knife/                     everything under a folder (a trailing slash)
    sound/weapons/knife/*.wav                a glob over game paths (* stays within one folder)
    @ C:/some/other/file.bsp maps/x.bsp      a file from outside the game folders, copied to that game path
Files packed inside the map are not copied again. A reference that the game files do not have is reported
as missing and written to game/missing.txt. Files already in game/csgo are left alone, so this is cheap to rerun.
"""
import io
import os
import re
import shutil
import struct
import sys
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from vpk import VPK, GameFiles, norm                                       # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'game', 'csgo')
MANIFEST = os.path.join(ROOT, 'game', 'manifest.txt')
DEFAULT_CSGO = os.environ.get('CSGO_DIR', r'D:/SteamLibrary/steamapps/common/csgo legacy/csgo')

TEXTURE_KEYS = None          # any $key whose value names an existing .vtf counts
MODEL_SUFFIXES = ('.vvd', '.dx90.vtx', '.phy', '.ani')
SKY_SIDES = ('bk', 'dn', 'ft', 'lf', 'rt', 'up')


class Extractor:
    def __init__(self, csgo):
        loose = [csgo]
        vpks = [os.path.join(csgo, 'pak01_dir.vpk')]
        self.files = GameFiles(loose, [v for v in vpks if os.path.exists(v)])
        self.done, self.missing, self.copied = set(), set(), 0
        self.packed = set()               # lower-case paths packed in the map(s)

    # ------------------------------------------------------------------ basic copy
    def has(self, path):
        path = norm(path)
        return path in self.packed or os.path.isfile(os.path.join(OUT, *path.split('/'))) or path in self.files

    def read(self, path):
        path = norm(path)
        local = os.path.join(OUT, *path.split('/'))
        if os.path.isfile(local):
            with open(local, 'rb') as f:
                return f.read()
        return self.files.read(path)

    def copy(self, path, required=True):
        """Copy one game path; returns its bytes, or None if the game does not have it."""
        path = norm(path)
        if path in self.packed:
            return None
        local = os.path.join(OUT, *path.split('/'))
        if os.path.isfile(local):
            with open(local, 'rb') as f:
                return f.read()
        try:
            data = self.files.read(path)
        except KeyError:
            if required:
                self.missing.add(path)
            return None
        os.makedirs(os.path.dirname(local), exist_ok=True)
        with open(local, 'wb') as f:
            f.write(data)
        self.copied += 1
        return data

    # ------------------------------------------------------------------ by kind
    def add(self, path, required=True):
        path = norm(path)
        if path in self.done:
            return
        self.done.add(path)
        if path.endswith('.mdl'):
            self.model(path, required)
        elif path.endswith('.vmt'):
            self.material(path, required)
        elif path.endswith('.bsp'):
            self.bsp(path)
        elif path.endswith('.vtf'):
            self.copy(path, required)
        else:
            self.copy(path, required)

    def material(self, path, required=True):
        data = self.copy(path, required)
        if data is None:
            return
        text = data.decode('latin-1')
        for m in re.finditer(r'"?(\$?[\w%]+)"?[ \t]+"([^"\r\n]*)"|"?(\$?[\w%]+)"?[ \t]+([^\s"{}]+)', text):
            key = (m.group(1) or m.group(3) or '').lower()
            value = (m.group(2) if m.group(2) is not None else m.group(4) or '').strip().replace('\\', '/')
            if not value or value.startswith('[') or key.startswith('%'):
                continue
            if key == 'include':
                self.add(value)
                continue
            if key == '$envmap' and value.lower() == 'env_cubemap':
                continue
            stem = value.lower()
            if stem.startswith('materials/'):
                stem = stem[len('materials/'):]
            stem = re.sub(r'\.(vtf|vmt)$', '', stem)
            if not re.fullmatch(r'[\w\-./]+', stem):
                continue
            if self.has(f'materials/{stem}.vtf'):
                self.add(f'materials/{stem}.vtf')
            elif key in ('$bottommaterial', '$underwateroverlay', '$material') and self.has(f'materials/{stem}.vmt'):
                self.add(f'materials/{stem}.vmt')

    def model(self, path, required=True):
        data = self.copy(path, required)
        if data is None:
            return
        stem = path[:-4]
        for suffix in MODEL_SUFFIXES:
            self.copy(stem + suffix, required=False)          # animation-only models have no mesh files
        if data[:4] != b'IDST':
            return
        # textures and the folders to look in
        count, off = struct.unpack_from('<ii', data, 204)
        textures = [cstr(data, off + i * 64 + struct.unpack_from('<i', data, off + i * 64)[0]) for i in range(count)]
        count, off = struct.unpack_from('<ii', data, 212)
        folders = [cstr(data, struct.unpack_from('<i', data, off + i * 4)[0]) for i in range(count)]
        for tex in textures:
            tex = tex.replace('\\', '/').lower().strip('/')
            found = False
            for folder in folders:
                folder = folder.replace('\\', '/').lower().strip('/')
                candidate = f'materials/{folder}/{tex}.vmt' if folder else f'materials/{tex}.vmt'
                if self.has(candidate):
                    self.add(candidate)
                    found = True
                    break
            if not found:
                self.missing.add(f'materials/{folders[0] if folders else ""}/{tex}.vmt (for {path})'.replace('//', '/'))
        # $includemodel: animation sets and shared skeletons
        count, off = struct.unpack_from('<ii', data, 336)
        for i in range(count):
            o = off + i * 8
            name = cstr(data, o + struct.unpack_from('<i', data, o + 4)[0]).replace('\\', '/').lower()
            if name:
                self.add(name if name.startswith('models/') else 'models/' + name)

    def bsp(self, path):
        data = self.copy(path)
        if data is None:
            return
        self.map_contents(data)

    def map_contents(self, data):
        lumps = [struct.unpack_from('<iiii', data, 8 + i * 16) for i in range(64)]

        def lump(i):
            o, n = lumps[i][:2]
            return data[o:o + n]
        pak = lump(40)
        if pak:
            self.packed |= {n.lower() for n in zipfile.ZipFile(io.BytesIO(pak)).namelist()}
        strdata = lump(43)
        names = set(n.decode('latin-1').lower() for n in strdata.split(b'\0') if n)
        for name in names:
            name = name.replace('\\', '/')
            mat = f'materials/{name}.vmt'
            if mat in self.packed:
                # a packed patch material: copy what it includes and names, without copying itself
                z = zipfile.ZipFile(io.BytesIO(pak))
                real = next(n for n in z.namelist() if n.lower() == mat)
                text = z.read(real).decode('latin-1')
                for m in re.finditer(r'"?include"?\s+"([^"]+)"', text, re.I):
                    self.add(m.group(1))
                for m in re.finditer(r'"?\$\w+"?\s+"?([\w\-./\\]+)"?', text):
                    stem = m.group(1).replace('\\', '/').lower()
                    if self.has(f'materials/{stem}.vtf'):
                        self.add(f'materials/{stem}.vtf')
                continue
            self.add(mat)
        entities = [dict(re.findall(r'"([^"]*)"\s*"([^"]*)"', block))
                    for block in re.findall(r'\{([^{}]*)\}', lump(0).decode('latin-1'))]
        for e in entities:
            for key, value in e.items():
                v = value.replace('\\', '/').lower().strip()
                if v.endswith('.mdl'):
                    self.add(v)
                elif v.endswith(('.vmt', '.spr')) and not v.startswith('*'):
                    self.add(v if v.startswith('materials/') else 'materials/' + v, required=False)
                elif v.endswith(('.wav', '.mp3')):
                    self.add('sound/' + v.lstrip('*#@)^<>(}!?'), required=False)
                elif key in ('material', 'texture') and v and not v.startswith('*'):
                    self.add(f'materials/{v}.vmt', required=False)
            sky = e.get('skyname')
            if sky:
                for side in SKY_SIDES:
                    self.add(f'materials/skybox/{sky.lower()}{side}.vmt', required=False)
        # static props
        game = lump(35)
        for k in range(struct.unpack_from('<i', game, 0)[0]):
            gid, _, _, ofs, ln = struct.unpack_from('<4sHHii', game, 4 + k * 16)
            if gid == b'prps':
                b = data[ofs:ofs + ln]
                count = struct.unpack_from('<i', b, 0)[0]
                for i in range(count):
                    self.add(b[4 + i * 128:132 + i * 128].split(b'\0')[0].decode().lower())

    # ------------------------------------------------------------------ the manifest
    def expand(self, entry):
        entry = norm(entry)
        if any(c in entry for c in '*?['):
            prefix = entry.split('*')[0].split('?')[0].split('[')[0]
            pattern = re.compile(''.join('[^/]*' if c == '*' else '[^/]' if c == '?' else re.escape(c) for c in entry))
            return [p for p in self.listing(prefix) if pattern.fullmatch(p)]
        if entry.endswith('/'):
            return self.listing(entry)
        return [entry]

    def listing(self, prefix):
        found = set()
        for v in self.files.vpks:
            found.update(v.find(prefix))
        for d in self.files.loose:
            base = os.path.join(d, *prefix.rstrip('/').split('/'))
            for root, _, names in os.walk(base if os.path.isdir(base) else os.path.dirname(base)):
                for n in names:
                    rel = os.path.relpath(os.path.join(root, n), d).replace('\\', '/').lower()
                    if rel.startswith(prefix):
                        found.add(rel)
        return sorted(found)


def cstr(d, off):
    return d[off:d.index(b'\0', off)].decode('utf-8', 'replace')


def main(csgo=DEFAULT_CSGO):
    ex = Extractor(csgo)
    with open(MANIFEST, encoding='utf-8') as f:
        lines = [l.split('#', 1)[0].strip() for l in f]
    for line in filter(None, lines):
        if line.startswith('@'):
            src, dest = line[1:].strip().rsplit(' ', 1)
            dest = norm(dest)
            local = os.path.join(OUT, *dest.split('/'))
            if not os.path.isfile(local):
                os.makedirs(os.path.dirname(local), exist_ok=True)
                shutil.copyfile(src.strip(), local)
                ex.copied += 1
            ex.add(dest)
            continue
        paths = ex.expand(line)
        if not paths:
            ex.missing.add(line)
        for p in paths:
            ex.add(p)
    missing = sorted(ex.missing)
    with open(os.path.join(ROOT, 'game', 'missing.txt'), 'w', encoding='utf-8') as f:
        f.write(''.join(m + '\n' for m in missing))
    total = sum(os.path.getsize(os.path.join(r, n)) for r, _, ns in os.walk(OUT) for n in ns)
    print(f'{ex.copied} files copied; game/csgo holds {total / 1e6:.1f} MB; {len(missing)} missing (game/missing.txt)')


if __name__ == '__main__':
    main(*sys.argv[1:])
