"""Tiny glTF evaluator for tests: node world matrices at an animation time, skinned vertex positions,
and Source-style bone merge of an arms file onto a weapon file (as web/js/viewmodel.js does)."""
import json
import struct

import numpy as np

COMP = {5126: 'f4', 5125: 'u4', 5123: 'u2', 5121: 'u1'}
NCOMP = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}


def qmat(q):
    x, y, z, w = q
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


class Gltf:
    def __init__(self, path):
        with open(path, 'rb') as f:
            d = f.read()
        jl = struct.unpack_from('<I', d, 12)[0]
        self.j = json.loads(d[20:20 + jl])
        self.bin = d[20 + jl + 8:]
        self.nodes = self.j['nodes']
        self.parent = {}
        for i, n in enumerate(self.nodes):
            for c in n.get('children', []):
                self.parent[c] = i
        self.anims = {a['name']: a for a in self.j.get('animations', [])}

    def acc(self, k):
        a = self.j['accessors'][k]
        bv = self.j['bufferViews'][a['bufferView']]
        n = NCOMP[a['type']]
        arr = np.frombuffer(self.bin, COMP[a['componentType']], a['count'] * n, bv.get('byteOffset', 0) + a.get('byteOffset', 0))
        return arr.reshape(a['count'], n) if n > 1 else arr

    def local(self, overrides=None):
        out = []
        for i, n in enumerate(self.nodes):
            t = np.array(n.get('translation', [0, 0, 0]), 'f8')
            r = np.array(n.get('rotation', [0, 0, 0, 1]), 'f8')
            s = np.array(n.get('scale', [1, 1, 1]), 'f8')
            if overrides and i in overrides:
                t = overrides[i].get('translation', t)
                r = overrides[i].get('rotation', r)
            m = np.eye(4)
            m[:3, :3] = qmat(r / np.linalg.norm(r)) * s
            m[:3, 3] = t
            out.append(m)
        return out

    def sample(self, anim, t):
        a = self.anims[anim]
        over = {}
        for ch in a['channels']:
            s = a['samplers'][ch['sampler']]
            ts, vs = self.acc(s['input']), self.acc(s['output']).astype('f8')
            if len(ts) == 1 or t <= ts[0]:
                v = vs[0]
            elif t >= ts[-1]:
                v = vs[-1]
            else:
                k = int(np.searchsorted(ts, t) - 1)
                f = (t - ts[k]) / (ts[k + 1] - ts[k])
                v = vs[k] * (1 - f) + vs[k + 1] * f
                if ch['target']['path'] == 'rotation':
                    v /= np.linalg.norm(v)
            over.setdefault(ch['target']['node'], {})[ch['target']['path']] = v
        return over

    def world(self, local, base=np.eye(4), fixed=None):
        out = [None] * len(self.nodes)

        def get(i):
            if out[i] is None:
                if fixed and i in fixed:
                    out[i] = fixed[i]
                else:
                    p = self.parent.get(i)
                    out[i] = (base if p is None else get(p)) @ local[i]
            return out[i]
        for i in range(len(self.nodes)):
            get(i)
        return out

    def skinned(self, world):
        """[(mesh name, material index, positions Nx3 in world, triangles)]."""
        res = []
        for i, n in enumerate(self.nodes):
            if 'mesh' not in n:
                continue
            skin = self.j['skins'][n['skin']]
            joints = skin['joints']
            ibm = self.acc(skin['inverseBindMatrices']).reshape(-1, 4, 4).transpose(0, 2, 1).astype('f8')
            mats = np.array([world[j] @ ibm[k] for k, j in enumerate(joints)])
            for p in self.j['meshes'][n['mesh']]['primitives']:
                pos = self.acc(p['attributes']['POSITION']).astype('f8')
                J = self.acc(p['attributes']['JOINTS_0']).astype(int)
                W = self.acc(p['attributes']['WEIGHTS_0']).astype('f8')
                h = np.c_[pos, np.ones(len(pos))]
                v = np.zeros((len(pos), 4))
                for c in range(4):
                    v += W[:, c:c + 1] * np.einsum('nij,nj->ni', mats[J[:, c]], h)
                res.append((self.j['meshes'][n['mesh']].get('name'), p['material'], v[:, :3],
                            self.acc(p['indices']).reshape(-1, 3)))
        return res

    def node_index(self, name):
        for i, n in enumerate(self.nodes):
            if n.get('name') == name:
                return i
        return -1


def bonemerge(weapon, weapon_world, arms):
    """World matrices of the arms' nodes: bones named like a weapon bone copy its matrix."""
    names = {n.get('name'): i for i, n in enumerate(weapon.nodes) if 'mesh' not in n}
    fixed = {}
    for i, n in enumerate(arms.nodes):
        k = names.get(n.get('name'))
        if k is not None and n.get('name') != 'source':
            fixed[i] = weapon_world[k]
    return arms.world(arms.local(), fixed=fixed)
