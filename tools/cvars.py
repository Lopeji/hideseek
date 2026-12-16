"""Read console variable defaults out of CS:GO's own binaries (32-bit server.dll, client.dll, engine.dll).

A Source ConVar is registered by a static constructor, ConVar(name, default, flags, help), which the compiler
emits as `push help; push flags; push default; push name; mov ecx, <convar>; call ConVar::ConVar`.
This finds `push imm32` instructions whose operand points at a cvar name string and reads the string
pushed just before it (the default) and, when present, the help text pushed before the flags.

usage: python tools/cvars.py [dll ...] -- name [name ...]     prints  name = "default"  (dll)  help
       python tools/cvars.py [dll ...] -- --prefix sv_          every cvar starting with sv_
default dlls: server.dll, client.dll and engine.dll of the CS:GO install below.
"""
import os
import re
import struct
import sys

CSGO = os.environ.get('CSGO_DIR', 'D:/SteamLibrary/steamapps/common/csgo legacy')
DEFAULT_DLLS = [f'{CSGO}/csgo/bin/server.dll', f'{CSGO}/csgo/bin/client.dll', f'{CSGO}/bin/engine.dll']


class Image:
    def __init__(self, path):
        self.path = path
        self.data = open(path, 'rb').read()
        d = self.data
        pe = struct.unpack_from('<I', d, 0x3C)[0]
        assert d[pe:pe + 4] == b'PE\0\0', path
        count = struct.unpack_from('<H', d, pe + 6)[0]
        opt_size = struct.unpack_from('<H', d, pe + 20)[0]
        opt = pe + 24
        assert struct.unpack_from('<H', d, opt)[0] == 0x10B, 'only 32-bit images'
        self.base = struct.unpack_from('<I', d, opt + 28)[0]
        self.sections = []
        for i in range(count):
            s = opt + opt_size + i * 40
            name = d[s:s + 8].rstrip(b'\0').decode()
            vsize, va, rsize, raw = struct.unpack_from('<IIII', d, s + 8)
            self.sections.append((name, va, max(vsize, rsize), raw, rsize))

    def va_of(self, off):
        for _, va, _, raw, rsize in self.sections:
            if raw <= off < raw + rsize:
                return self.base + va + off - raw
        return None

    def off_of(self, addr):
        rva = addr - self.base
        for _, va, size, raw, rsize in self.sections:
            if va <= rva < va + min(size, rsize):
                return raw + rva - va
        return None

    def cstr(self, addr):
        off = self.off_of(addr)
        if off is None:
            return None
        end = self.data.find(b'\0', off, off + 4096)
        if end < 0:
            return None
        try:
            s = self.data[off:end].decode('ascii')
        except UnicodeDecodeError:
            return None
        return s if all(32 <= ord(c) < 127 or c in '\t\n' for c in s) else None

    def code(self):
        for name, va, size, raw, rsize in self.sections:
            if name == '.text':
                return raw, raw + rsize
        raise ValueError('no .text')


def cvars(image, wanted=None, prefix=None):
    """yields (name, default, help) for every ConVar registration found."""
    d = image.data
    names = {}                                  # address of a name string -> name
    for m in re.finditer(rb'(?<=\0)[a-z][a-z0-9_]{2,63}\0', d):
        s = m.group()[:-1].decode()
        if (wanted and s in wanted) or (prefix and s.startswith(prefix)):
            addr = image.va_of(m.start())
            if addr is not None:
                names[addr] = s
    start, end = image.code()
    seen = set()
    for addr, name in names.items():
        needle = b'\x68' + struct.pack('<I', addr)
        pos = d.find(needle, start, end)
        while pos >= 0:
            # push default immediately before the push of the name
            if d[pos - 5] == 0x68:
                default = image.cstr(struct.unpack_from('<I', d, pos - 4)[0])
                if default is not None:
                    help_text = ''
                    # flags: push imm8 (6A xx) or push imm32 (68 xxxxxxxx); help pushed before it
                    for back in (pos - 5 - 2, pos - 5 - 5):
                        if d[back] in (0x6A, 0x68) and d[back - 5] == 0x68:
                            help_text = image.cstr(struct.unpack_from('<I', d, back - 4)[0]) or ''
                            if help_text:
                                break
                    key = (name, default)
                    if key not in seen:
                        seen.add(key)
                        yield name, default, help_text
            pos = d.find(needle, pos + 1, end)


def main(argv):
    if '--' in argv:
        i = argv.index('--')
        dlls, rest = argv[:i] or DEFAULT_DLLS, argv[i + 1:]
    else:
        dlls, rest = DEFAULT_DLLS, argv
    prefix = None
    if rest[:1] == ['--prefix']:
        prefix, rest = rest[1], rest[2:]
    wanted = set(rest)
    for path in dlls:
        image = Image(path)
        for name, default, help_text in sorted(cvars(image, wanted, prefix)):
            print(f'{name} = "{default}"  ({os.path.basename(path)})  {help_text}')


if __name__ == '__main__':
    main(sys.argv[1:])
