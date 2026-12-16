"""Reader for Source engine studio models, versions 44-49 (.mdl + .vvd + .dx90.vtx).

load(mdl_path) -> [(material_name, positions Nx3, normals Nx3, uvs Nx2, tris Mx3), ...]
for LOD0 and body 0, in Source model space (Z up, units), triangles counter-clockwise
seen from the front. UVs have their origin top-left, as in glTF. Normals are the file's,
except for a mesh where they do not fit the geometry: those are turned by a quarter turn
if that fixes them, and rebuilt from the triangles if not.

load_skinned(mdl_path) additionally gives the skeleton and the vertex bone weights.
"""
import itertools
import os
import struct

import numpy as np

VERSIONS = range(44, 50)
VERTEX = np.dtype([('w', '<f4', 3), ('b', 'u1', 3), ('n', 'u1'),
                   ('pos', '<f4', 3), ('nrm', '<f4', 3), ('uv', '<f4', 2)])
STRIP_VERTEX = np.dtype([('wi', 'u1', 3), ('nb', 'u1'), ('id', '<u2'), ('bone', 'u1', 3)])


def _cstr(d, off):
    return d[off:d.index(b'\0', off)].decode('utf-8', 'replace')


def _ints(d, off, n):
    return struct.unpack_from('<%di' % n, d, off)


def _floats(d, off, n):
    return np.array(struct.unpack_from('<%df' % n, d, off), 'f8')


def _read(path):
    with open(path, 'rb') as f:
        return f.read()


class MDL:
    """The parts of a .mdl needed for geometry and skeleton. `data` keeps the raw file."""

    def __init__(self, path):
        d = self.data = _read(path)
        self.path = path
        if d[:4] != b'IDST':
            raise ValueError('%s: not a studio model' % path)
        self.version, self.checksum = _ints(d, 4, 2)
        if self.version not in VERSIONS:
            raise ValueError('%s: unsupported model version %d' % (path, self.version))
        self.name = _cstr(d, 12)
        self.hull_min, self.hull_max = _floats(d, 104, 3), _floats(d, 116, 3)
        self.flags = _ints(d, 152, 1)[0]
        self.bones = self._bones()
        self.textures = self._textures()
        self.cdmaterials = self._cdmaterials()
        self.skins = self._skins()
        self.bodyparts = self._bodyparts()

    def _bones(self):
        d = self.data
        count, off = _ints(d, 156, 2)
        bones = []
        for i in range(count):
            o = off + i * 216
            name_off, parent = _ints(d, o, 2)
            bones.append({
                'name': _cstr(d, o + name_off), 'parent': parent,
                'pos': _floats(d, o + 32, 3), 'quat': _floats(d, o + 44, 4),   # x y z w, local to parent
                'rot': _floats(d, o + 60, 3),                                  # the same as euler radians
                'posscale': _floats(d, o + 72, 3), 'rotscale': _floats(d, o + 84, 3),
                'poseToBone': _floats(d, o + 96, 12).reshape(3, 4),
                'qalignment': _floats(d, o + 144, 4), 'flags': _ints(d, o + 160, 1)[0],
            })
        return bones

    def _textures(self):
        d = self.data
        count, off = _ints(d, 204, 2)
        return [_cstr(d, off + i * 64 + _ints(d, off + i * 64, 1)[0]) for i in range(count)]

    def _cdmaterials(self):
        d = self.data
        count, off = _ints(d, 212, 2)
        return [_cstr(d, _ints(d, off + i * 4, 1)[0]) for i in range(count)]

    def _skins(self):
        refs, families, off = _ints(self.data, 220, 3)
        return [struct.unpack_from('<%dh' % refs, self.data, off + f * refs * 2) for f in range(families)]

    def material(self, ref):
        if self.skins and ref < len(self.skins[0]):
            ref = self.skins[0][ref]
        return self.textures[ref] if 0 <= ref < len(self.textures) else ''

    def _bodyparts(self):
        d = self.data
        count, off = _ints(d, 232, 2)
        parts = []
        for i in range(count):
            o = off + i * 16
            name_off, nmodels, base, model_off = _ints(d, o, 4)
            models = []
            for m in range(nmodels):
                mo = o + model_off + m * 148
                nmeshes, mesh_off, nverts, vertex_index = _ints(d, mo + 72, 4)
                meshes = []
                for k in range(nmeshes):
                    ko = mo + mesh_off + k * 116
                    material, _, numverts, vertex_offset = _ints(d, ko, 4)
                    meshes.append({'material': material, 'numvertices': numverts, 'vertexoffset': vertex_offset})
                models.append({'name': _cstr(d, mo), 'numvertices': nverts,
                               'firstvertex': vertex_index // VERTEX.itemsize, 'meshes': meshes})
            parts.append({'name': _cstr(d, o + name_off), 'base': base, 'models': models})
        return parts


def read_vvd(path, checksum=None):
    """LOD0 vertices, fixups applied."""
    d = _read(path)
    if d[:4] != b'IDSV':
        raise ValueError('%s: not a vertex file' % path)
    version, check, nlods = _ints(d, 4, 3)
    if version != 4:
        raise ValueError('%s: unsupported vvd version %d' % (path, version))
    if checksum is not None and check != checksum:
        raise ValueError('%s: does not belong to this model (checksum)' % path)
    counts = _ints(d, 16, 8)
    nfix, fix_off, vert_off, _ = _ints(d, 48, 4)
    if not nfix:
        return np.frombuffer(d, VERTEX, counts[0], vert_off)
    runs = []
    for i in range(nfix):
        lod, first, n = _ints(d, fix_off + i * 12, 3)
        if lod >= 0 and n:
            runs.append(np.frombuffer(d, VERTEX, n, vert_off + first * VERTEX.itemsize))
    return np.concatenate(runs)


def _strip_group(d, off, numverts, strip_size):
    """(original mesh vertex ids, triangles) of one strip group; raises if it does not make sense."""
    nv, vo, ni, io, ns, so = _ints(d, off, 6)
    if not (0 <= nv <= 65536 and 0 <= ni <= 3000000 and 0 <= ns <= 4096):
        raise ValueError('bad strip group')
    if off + vo + nv * 9 > len(d) or off + io + ni * 2 > len(d) or off + so + ns * strip_size > len(d) \
            or min(vo, io, so) < 0:
        raise ValueError('strip group outside file')
    ids = np.frombuffer(d, STRIP_VERTEX, nv, off + vo)['id'].astype(np.int64)
    idx = np.frombuffer(d, '<u2', ni, off + io).astype(np.int64)
    if (nv and ids.max() >= numverts) or (ni and idx.max() >= nv):
        raise ValueError('strip group index out of range')
    tris = [np.zeros((0, 3), np.int64)]
    for s in range(ns):
        h = off + so + s * strip_size
        n, first = _ints(d, h, 2)
        flags = d[h + 18]
        if n < 0 or first < 0 or first + n > ni or flags not in (1, 2):
            raise ValueError('bad strip')
        run = idx[first:first + n]
        if flags == 1:                                   # triangle list
            if n % 3:
                raise ValueError('bad triangle list')
            tris.append(run.reshape(-1, 3))
        elif n >= 3:                                     # triangle strip
            t = np.stack([run[:-2], run[1:-1], run[2:]], 1)
            t[1::2] = t[1::2][:, [1, 0, 2]]
            tris.append(t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])])
    return ids, np.concatenate(tris)


def _vtx_meshes(d, mdl, group_size, strip_size):
    """[(mesh, model, ids, tris)] for body 0 at LOD0."""
    nparts, part_off = _ints(d, 28, 2)
    if nparts != len(mdl.bodyparts):
        raise ValueError('vtx body parts do not match')
    out = []
    for p, part in enumerate(mdl.bodyparts):
        if not part['models']:
            continue
        po = part_off + p * 8
        nmodels, model_off = _ints(d, po, 2)
        if nmodels != len(part['models']):
            raise ValueError('vtx models do not match')
        model = part['models'][0]
        mo = po + model_off
        nlods, lod_off = _ints(d, mo, 2)
        if nlods < 1:
            continue
        lo = mo + lod_off
        nmeshes, mesh_off = _ints(d, lo, 2)
        if nmeshes != len(model['meshes']):
            raise ValueError('vtx meshes do not match')
        for k, mesh in enumerate(model['meshes']):
            ko = lo + mesh_off + k * 9
            ngroups, group_off = _ints(d, ko, 2)
            if not 0 <= ngroups <= 16:
                raise ValueError('bad mesh header')
            ids, tris, base = [], [], 0
            for g in range(ngroups):
                i, t = _strip_group(d, ko + group_off + g * group_size, mesh['numvertices'], strip_size)
                ids.append(i)
                tris.append(t + base)
                base += len(i)
            if base:
                out.append((mesh, model, np.concatenate(ids), np.concatenate(tris)))
    return out


def _find_vtx(stem):
    for ext in ('.dx90.vtx', '.vtx', '.dx80.vtx', '.sw.vtx'):
        if os.path.exists(stem + ext):
            return stem + ext
    raise FileNotFoundError(stem + '.dx90.vtx')


def _face_normals(pos, tris):
    """Unnormalised (area weighted) normals of counter-clockwise triangles."""
    return np.cross(pos[tris[:, 1]] - pos[tris[:, 0]], pos[tris[:, 2]] - pos[tris[:, 0]])


def _axis_rotations():
    for perm in itertools.permutations(range(3)):
        for signs in itertools.product((1.0, -1.0), repeat=3):
            m = np.eye(3)[list(perm)] * np.array(signs)[:, None]
            if np.linalg.det(m) > 0:
                yield m


def _fix_normals(v, tris):
    """Some files store normals that do not fit their geometry (rotated by a quarter turn
    against the positions, or plain wrong). Turn them back, or else rebuild them."""
    if not len(tris):
        return
    face = _face_normals(v['pos'].astype('f8'), tris)
    stored = v['nrm'].astype('f8')

    def agreement(n):
        return ((face * n[tris].sum(1)).sum(1) > 0).mean()

    if agreement(stored) >= 0.95:
        return
    best = max(_axis_rotations(), key=lambda m: agreement(stored @ m.T))
    if agreement(stored @ best.T) >= 0.98:
        v['nrm'] = stored @ best.T
        return
    smooth = np.zeros_like(stored)
    for corner in range(3):
        np.add.at(smooth, tris[:, corner], face)
    length = np.linalg.norm(smooth, axis=1, keepdims=True)
    v['nrm'] = np.where(length > 0, smooth / np.where(length > 0, length, 1), stored)


def _meshes(mdl):
    stem = mdl.path[:-4]
    verts = read_vvd(stem + '.vvd', mdl.checksum)
    d = _read(_find_vtx(stem))
    if _ints(d, 0, 1)[0] != 7:
        raise ValueError('%s: unsupported vtx version' % stem)
    # newer branches append two topology fields to the strip group and strip headers
    error = None
    for group_size, strip_size in ((25, 27), (33, 35)):
        try:
            found = _vtx_meshes(d, mdl, group_size, strip_size)
            break
        except (ValueError, struct.error) as e:
            error = e
    else:
        raise ValueError('%s: cannot read strip data (%s)' % (stem, error))
    out = []
    for mesh, model, ids, tris in found:
        used, inverse = np.unique(model['firstvertex'] + mesh['vertexoffset'] + ids, return_inverse=True)
        tris = inverse.reshape(-1)[tris][:, [0, 2, 1]]     # Source is clockwise-front; we want CCW
        tris = tris[(tris[:, 0] != tris[:, 1]) & (tris[:, 1] != tris[:, 2]) & (tris[:, 0] != tris[:, 2])]
        v = verts[used]                                    # a copy, safe to correct
        _fix_normals(v, tris)
        out.append((mdl.material(mesh['material']), v, tris.astype(np.int64)))
    return out


def load(mdl_path):
    mdl = MDL(str(mdl_path))
    return [(name, v['pos'].astype('f4'), v['nrm'].astype('f4'), v['uv'].astype('f4'), tris)
            for name, v, tris in _meshes(mdl)]


def load_skinned(mdl_path):
    """(MDL, [{material, positions, normals, uvs, joints Nx3, weights Nx3, tris}])."""
    mdl = MDL(str(mdl_path))
    out = []
    for name, v, tris in _meshes(mdl):
        n = np.clip(v['n'].astype(int), 1, 3)
        used = np.arange(3)[None, :] < n[:, None]
        weights = np.where(used, v['w'], 0).astype('f4')
        total = weights.sum(1, keepdims=True)
        weights = np.where(total > 0, weights / np.where(total > 0, total, 1), [1, 0, 0]).astype('f4')
        out.append({'material': name, 'positions': v['pos'].astype('f4'), 'normals': v['nrm'].astype('f4'),
                    'uvs': v['uv'].astype('f4'), 'joints': np.where(weights > 0, v['b'], 0).astype(np.uint8),
                    'weights': weights, 'tris': tris})
    return mdl, out


def cdmaterials(mdl_path):
    """The model's material search folders, e.g. ['models\\\\props\\\\cs_office\\\\']."""
    return MDL(str(mdl_path)).cdmaterials
