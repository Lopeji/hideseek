"""Read CS:GO's Panorama code archive, csgo/panorama/code.pbin.

The file is 'PAN' + a version byte + a signature block, then an ordinary stored (uncompressed) zip whose offsets
count from the start of the file, so zipfile reads it as it is. Names inside use backslashes
(panorama\\layout\\hud\\hud.xml); this reader gives them with forward slashes, lower case.
Comments in the layouts, styles and scripts were blanked to spaces by Valve's build; the rest is the source.

    from pbin import Pbin
    code = Pbin(r'D:/SteamLibrary/steamapps/common/csgo legacy/csgo/panorama/code.pbin')
    code.read('panorama/layout/hud/hud.xml')        # bytes, KeyError if absent
    code.find('panorama/styles/hud/')                # names starting with this

usage: python tools/pbin.py [code.pbin] [prefix]            list the files (under prefix)
       python tools/pbin.py [code.pbin] -x <out> [prefix]   extract them to <out>/<name>
"""
import io
import os
import sys
import zipfile

DEFAULT = os.path.join(os.environ.get('CSGO_DIR', r'D:/SteamLibrary/steamapps/common/csgo legacy/csgo'),
                       'panorama', 'code.pbin')


class Pbin:
    def __init__(self, path=DEFAULT):
        with open(path, 'rb') as f:
            data = f.read()
        if data[:3] != b'PAN':
            raise ValueError(f'{path}: not a Panorama code.pbin')
        self.version = data[3]
        self.zip = zipfile.ZipFile(io.BytesIO(data))
        self.names = {}
        for info in self.zip.infolist():
            self.names[info.filename.replace('\\', '/').lower()] = info

    def __contains__(self, name):
        return name.replace('\\', '/').lower() in self.names

    def read(self, name):
        return self.zip.read(self.names[name.replace('\\', '/').lower()])

    def find(self, prefix='', suffix=''):
        prefix, suffix = prefix.lower(), suffix.lower()
        return sorted(n for n in self.names if n.startswith(prefix) and n.endswith(suffix))


def main(argv):
    path = argv[0] if argv and argv[0].endswith('.pbin') else DEFAULT
    args = argv[1:] if argv and argv[0].endswith('.pbin') else argv
    code = Pbin(path)
    if args[:1] == ['-x']:
        out, prefix = args[1], (args[2] if len(args) > 2 else '')
        for name in code.find(prefix):
            target = os.path.join(out, *name.split('/'))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, 'wb') as f:
                f.write(code.read(name))
        print(f'{len(code.find(prefix))} files to {out}')
        return
    for name in code.find(args[0] if args else ''):
        print(name, code.names[name].file_size)


if __name__ == '__main__':
    main(sys.argv[1:])
