"""Minimal glTF 2.0 binary writer (no dependencies beyond numpy + Pillow)."""
import io
import json
import struct

import numpy as np

FLOAT, UINT, USHORT = 5126, 5125, 5123
ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER = 34962, 34963
TYPES = {1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4', 16: 'MAT4'}


class GLB:
    def __init__(self, generator='hideseek'):
        self.bin = bytearray()
        self.j = {'asset': {'version': '2.0', 'generator': generator},
                  'buffers': [], 'bufferViews': [], 'accessors': [], 'images': [], 'samplers': [],
                  'textures': [], 'materials': [], 'meshes': [], 'nodes': [], 'scenes': [{'nodes': []}],
                  'scene': 0, 'extensionsUsed': []}

    def use(self, ext):
        if ext not in self.j['extensionsUsed']:
            self.j['extensionsUsed'].append(ext)

    def _add(self, key, obj):
        self.j[key].append(obj)
        return len(self.j[key]) - 1

    def view(self, data, target=None):
        while len(self.bin) % 4:
            self.bin.append(0)
        bv = {'buffer': 0, 'byteOffset': len(self.bin), 'byteLength': len(data)}
        if target:
            bv['target'] = target
        self.bin += data
        return self._add('bufferViews', bv)

    def accessor(self, arr, target=ARRAY_BUFFER, minmax=False, normalized=False):
        arr = np.asarray(arr)
        if arr.dtype.kind == 'f':
            arr, comp = arr.astype('<f4'), FLOAT
        elif arr.dtype == np.uint16:
            arr, comp = arr.astype('<u2'), USHORT
        elif arr.dtype == np.uint8:
            comp = 5121
        else:
            arr, comp = arr.astype('<u4'), UINT
        arr = np.ascontiguousarray(arr)
        ncomp = 1 if arr.ndim == 1 else arr.shape[1]
        acc = {'bufferView': self.view(arr.tobytes(), target), 'componentType': comp,
               'count': int(arr.shape[0]), 'type': TYPES[ncomp]}
        if normalized:
            acc['normalized'] = True
        if minmax:
            acc['min'] = arr.min(0).tolist() if ncomp > 1 else [float(arr.min())]
            acc['max'] = arr.max(0).tolist() if ncomp > 1 else [float(arr.max())]
        return self._add('accessors', acc)

    def sampler(self, mag, minf, wrap=10497):
        return self._add('samplers', {'magFilter': mag, 'minFilter': minf, 'wrapS': wrap, 'wrapT': wrap})

    def texture(self, pil_image, sampler, name=None, jpeg=False):
        buf = io.BytesIO()
        if jpeg:
            pil_image.save(buf, 'JPEG', quality=90)
        else:
            pil_image.save(buf, 'PNG', optimize=False, compress_level=6)
        img = {'bufferView': self.view(buf.getvalue()), 'mimeType': 'image/jpeg' if jpeg else 'image/png'}
        if name:
            img['name'] = name
        return self._add('textures', {'source': self._add('images', img), 'sampler': sampler})

    def write(self, path):
        self.j['buffers'] = [{'byteLength': len(self.bin)}]
        for k in [k for k, v in self.j.items() if isinstance(v, list) and not v]:
            del self.j[k]
        js = json.dumps(self.j, separators=(',', ':')).encode()
        js += b' ' * (-len(js) % 4)
        bn = bytes(self.bin) + b'\0' * (-len(self.bin) % 4)
        total = 12 + 8 + len(js) + 8 + len(bn)
        with open(path, 'wb') as f:
            f.write(struct.pack('<4sII', b'glTF', 2, total))
            f.write(struct.pack('<I4s', len(js), b'JSON') + js)
            f.write(struct.pack('<I4s', len(bn), b'BIN\0') + bn)
