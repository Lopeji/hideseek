"""Read Valve VPK archives (version 1 and 2), the pak01_dir.vpk + pak01_NNN.vpk sets of CS:GO.

    from vpk import VPK
    pak = VPK(r'D:/SteamLibrary/steamapps/common/csgo legacy/csgo/pak01_dir.vpk')
    data = pak.read('scripts/items/items_game.txt')      # bytes, or KeyError
    pak.find('models/weapons/v_knife_default_ct')        # paths starting with this

usage: python tools/vpk.py <pak01_dir.vpk> [prefix]  lists the files, or those under prefix
"""
import os
import struct
import sys

SIGNATURE = 0x55AA1234
IN_DIR = 0x7FFF                    # archive index of data stored in the _dir.vpk itself, after the tree


class VPK:
    def __init__(self, dir_path):
        self.dir_path = dir_path
        self.base = dir_path[:-len('_dir.vpk')] if dir_path.endswith('_dir.vpk') else dir_path[:-4]
        with open(dir_path, 'rb') as f:
            head = f.read(28)
            sig, version, tree_size = struct.unpack_from('<III', head)
            if sig != SIGNATURE:
                raise ValueError(f'{dir_path}: not a VPK file')
            header = {1: 12, 2: 28}.get(version)
            if header is None:
                raise ValueError(f'{dir_path}: VPK version {version} not supported')
            f.seek(header)
            tree = f.read(tree_size)
        self.data_start = header + tree_size
        self.entries = {}          # path -> (archive, offset, length, preload bytes)
        self._parse(tree)

    def _parse(self, tree):
        pos = 0

        def string():
            nonlocal pos
            end = tree.index(b'\0', pos)
            s = tree[pos:end].decode('latin-1')
            pos = end + 1
            return s

        while True:
            ext = string()
            if not ext:
                break
            while True:
                folder = string()
                if not folder:
                    break
                while True:
                    name = string()
                    if not name:
                        break
                    _crc, preload, archive, offset, length, _end = struct.unpack_from('<IHHIIH', tree, pos)
                    pos += 18
                    small = tree[pos:pos + preload]
                    pos += preload
                    path = (name + '.' + ext) if folder == ' ' else f'{folder}/{name}.{ext}'
                    self.entries[path.lower()] = (archive, offset, length, small)

    def __contains__(self, path):
        return norm(path) in self.entries

    def read(self, path):
        archive, offset, length, small = self.entries[norm(path)]
        if length == 0:
            return small
        if archive == IN_DIR:
            file, offset = self.dir_path, offset + self.data_start
        else:
            file = f'{self.base}_{archive:03d}.vpk'
        with open(file, 'rb') as f:
            f.seek(offset)
            return small + f.read(length)

    def find(self, prefix='', suffix=''):
        prefix, suffix = norm(prefix), suffix.lower()
        return sorted(p for p in self.entries if p.startswith(prefix) and p.endswith(suffix))


def norm(path):
    return path.replace('\\', '/').lower().lstrip('/')


class GameFiles:
    """Files by game path: loose files first (e.g. the repo's game/csgo copy), then each VPK in order."""

    def __init__(self, loose=(), vpks=()):
        self.loose = [d for d in loose if d and os.path.isdir(d)]
        self.vpks = [v if isinstance(v, VPK) else VPK(v) for v in vpks if v]

    def locate(self, path):
        for d in self.loose:
            full = os.path.join(d, *norm(path).split('/'))
            if os.path.isfile(full):
                return full
        return None

    def __contains__(self, path):
        return self.locate(path) is not None or any(path in v for v in self.vpks)

    def read(self, path):
        full = self.locate(path)
        if full:
            with open(full, 'rb') as f:
                return f.read()
        for v in self.vpks:
            if path in v:
                return v.read(path)
        raise KeyError(path)


if __name__ == '__main__':
    pak = VPK(sys.argv[1])
    for p in pak.find(sys.argv[2] if len(sys.argv) > 2 else ''):
        print(p)
