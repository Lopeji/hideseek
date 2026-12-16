"""Viewmodels and player models -> web/models/*.glb (skinned, with named clips).

    python tools/export_models.py [asset folder] [output folder]

Sections: Source animation data, poses, procedural hands, glb writer, the models.
"""
import os
import struct
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcmodel  # noqa: E402
from glb import GLB  # noqa: E402

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
UNIT = 0.0254
TO_GLTF = np.array([[0, -1, 0], [0, 0, 1], [-1, 0, 0]], 'f8')     # Source +x fwd, +z up -> -z fwd, +y up


# ---------------------------------------------------------------- Source animation data
# A pose is (pos Nx3, quat Nx4 xyzw, moved N bool): bone transforms local to the parent, in
# the bone order of the file the animation is in; `moved` marks the bones the data sets, the
# others are at their bind pose. Animations kept in a .ani file that is not there still have
# their "zero frames" inside the .mdl: a few whole frames at a fixed spacing.

DELTA, FRAMEANIM = 0x04, 0x40
SAVE_POS, SAVE_ROT64, SAVE_ROT32 = 0x200000, 0x400000, 0x800000


def _ints(d, off, n):
    return struct.unpack_from('<%di' % n, d, off)


def _cstr(d, off):
    return d[off:d.index(b'\0', off)].decode('utf-8', 'replace')


def _with_w(x, y, z, negative):
    w = np.sqrt(max(0.0, 1 - x * x - y * y - z * z))
    return np.array([x, y, z, -w if negative else w])


def quat32(d, o):
    v = struct.unpack_from('<I', d, o)[0]
    return _with_w(((v & 0x7ff) - 1024) / 1024, (((v >> 11) & 0x3ff) - 512) / 512,
                   (((v >> 21) & 0x3ff) - 512) / 512, v >> 31)


def quat48(d, o):
    x, y, z = struct.unpack_from('<3H', d, o)
    return _with_w((x - 32768) / 32768, (y - 32768) / 32768, ((z & 0x7fff) - 16384) / 16384, z >> 15)


def quat48s(d, o):
    a, b, c = struct.unpack_from('<3H', d, o)
    first = (b >> 15) + (a >> 15) * 2                  # the component a holds; the fourth is rebuilt
    q = np.zeros(4)
    for k, v in enumerate((a, b, c)):
        q[(first + k) % 4] = ((v & 0x7fff) - 16384) / 23168
    last = np.sqrt(max(0.0, 1 - (q * q).sum()))
    q[(first + 3) % 4] = -last if c >> 15 else last
    return q


def quat64(d, o):
    v = struct.unpack_from('<Q', d, o)[0]
    x, y, z = (((v >> s) & 0x1fffff) for s in (0, 21, 42))
    return _with_w((x - 1048576) / 1048576.5, (y - 1048576) / 1048576.5, (z - 1048576) / 1048576.5, v >> 63)


def vec48(d, o):
    return np.frombuffer(d, '<f2', 3, o).astype('f8')


def euler_quat(rot):
    """Source RadianEuler (about x, then y, then z) to quaternion xyzw."""
    (sr, sp, sy), (cr, cp, cy) = np.sin(np.asarray(rot) / 2), np.cos(np.asarray(rot) / 2)
    return np.array([sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy,
                     cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy])


def _anim_value(d, off, frame):
    """One channel of the run length coded animation values."""
    k = frame
    valid, total = d[off], d[off + 1]
    while total <= k:
        k -= total
        off += (valid + 1) * 2
        valid, total = d[off], d[off + 1]
        if total == 0:
            return 0
    return struct.unpack_from('<h', d, off + 2 * (k + 1 if valid > k else valid))[0]


class Anims:
    """The animations and sequences of one .mdl (and its .ani, if that is there)."""

    def __init__(self, mdl_path):
        self.mdl = srcmodel.MDL(mdl_path)
        d = self.d = self.mdl.data
        ani = mdl_path[:-4] + '.ani'
        self.ani = None
        if os.path.exists(ani):
            with open(ani, 'rb') as f:
                self.ani = f.read()
        nblocks, block_off = _ints(d, 352, 2)
        self.blocks = [_ints(d, block_off + i * 8, 2) for i in range(nblocks)]

        count, off = _ints(d, 180, 2)
        self.anims = []
        for i in range(count):
            o = off + i * 100
            block, index = _ints(d, o + 52, 2)
            section, section_frames = _ints(d, o + 80, 2)
            span, zeros = struct.unpack_from('<hh', d, o + 88)
            self.anims.append({'offset': o, 'name': _cstr(d, o + _ints(d, o + 4, 1)[0]),
                               'fps': struct.unpack_from('<f', d, o + 8)[0], 'flags': _ints(d, o + 12, 1)[0],
                               'frames': _ints(d, o + 16, 1)[0], 'block': block, 'index': index,
                               'nmoves': _ints(d, o + 20, 1)[0], 'moves': _ints(d, o + 24, 1)[0],
                               'section': section, 'sectionframes': section_frames,
                               'zerospan': span, 'zerocount': zeros, 'zeroindex': _ints(d, o + 92, 1)[0]})

        count, off = _ints(d, 188, 2)
        nbones = len(self.mdl.bones)
        self.sequences = {}
        for i in range(count):
            o = off + i * 212
            label = _cstr(d, o + _ints(d, o + 4, 1)[0])
            grid = _ints(d, o + 68, 2)
            anims = struct.unpack_from('<%dh' % (grid[0] * grid[1]), d, o + _ints(d, o + 60, 1)[0])
            weights = _ints(d, o + 156, 1)[0]
            self.sequences[label] = {
                'grid': grid, 'anims': anims,
                'weights': np.array(struct.unpack_from('<%df' % nbones, d, o + weights))}

    def index(self, label):
        """The animation of a sequence; of a movement grid, the forward one."""
        seq = self.sequences[label]
        if seq['grid'] == (3, 3):
            for a in seq['anims']:
                if self.anims[a]['name'].endswith('N') and not self.anims[a]['name'].endswith(('NE', 'NW')):
                    return a
            return seq['anims'][4]
        return seq['anims'][0]

    def speed(self, index):
        """Ground speed (units/s) the animation was made for, 0 if it does not travel."""
        a = self.anims[index]
        if not a['nmoves'] or a['frames'] < 2:
            return 0.0
        last = a['offset'] + a['moves'] + (a['nmoves'] - 1) * 44
        travel = np.frombuffer(self.d, '<f4', 3, last + 32)
        return float(np.hypot(travel[0], travel[1]) / (a['frames'] - 1) * a['fps'])

    def bind(self):
        bones = self.mdl.bones
        return (np.array([b['pos'] for b in bones]), np.array([b['quat'] for b in bones]),
                np.zeros(len(bones), bool))

    def pose(self, index, frame):
        """One decoded frame, or None when its data is in a .ani we do not have."""
        a = self.anims[index]
        block, at = a['block'], a['index']
        if a['sectionframes']:
            if a['frames'] > a['sectionframes'] and frame >= a['frames'] - 1:
                section, frame = a['frames'] // a['sectionframes'] + 1, 0
            else:
                section = frame // a['sectionframes']
                frame -= section * a['sectionframes']
            block, at = _ints(self.d, a['offset'] + a['section'] + section * 8, 2)
        if block == 0:
            data, at = self.d, a['offset'] + at
        elif self.ani is not None and 0 < block < len(self.blocks):
            data, at = self.ani, self.blocks[block][0] + at
        else:
            return None
        return (self._frame_anim if a['flags'] & FRAMEANIM else self._rle_anim)(a, data, at, frame)

    def _frame_anim(self, a, d, base, frame):
        pos, quat, moved = self.bind()
        const_off, frame_off, frame_len = _ints(d, base, 3)
        flags = d[base + 24:base + 24 + len(pos)]
        c, f = base + const_off, base + frame_off + frame * frame_len
        start = f
        for i, fl in enumerate(flags):
            moved[i] = fl != 0
            if fl & 0x40:
                quat[i], c = quat48s(d, c), c + 6
            if fl & 0x02:
                quat[i], c = quat48(d, c), c + 6
            if fl & 0x01:
                pos[i], c = vec48(d, c), c + 6
            if fl & 0x80:
                quat[i], f = quat48s(d, f), f + 6
            if fl & 0x08:
                quat[i], f = quat48(d, f), f + 6
            if fl & 0x04:
                pos[i], f = vec48(d, f), f + 6
            if fl & 0x10:
                pos[i], f = np.frombuffer(d, '<f4', 3, f), f + 12
        if frame_off and f - start != frame_len:
            raise ValueError('%s: frame data does not add up (%d, %d)' % (a['name'], f - start, frame_len))
        return pos, quat, moved

    def _rle_anim(self, a, d, o, frame):
        pos, quat, moved = self.bind()
        delta = a['flags'] & DELTA
        while True:
            bone, flags, step = struct.unpack_from('<BBh', d, o)
            if bone >= len(pos):
                break
            b, p = self.mdl.bones[bone], o + 4
            moved[bone] = True
            if flags & 0x02:
                quat[bone] = quat48(d, p)
            elif flags & 0x20:
                quat[bone] = quat64(d, p)
            elif flags & 0x08:
                offs = struct.unpack_from('<3h', d, p)
                angles = np.array([_anim_value(d, p + off, frame) * s if off else 0.0
                                   for off, s in zip(offs, b['rotscale'])])
                quat[bone] = euler_quat(angles if delta else angles + b['rot'])
            if flags & 0x01:
                pos[bone] = vec48(d, p + (6 if flags & 0x02 else 0) + (8 if flags & 0x20 else 0))
            elif flags & 0x04:
                q = p + (6 if flags & 0x08 else 0)
                offs = struct.unpack_from('<3h', d, q)
                move = np.array([_anim_value(d, q + off, frame) * s if off else 0.0
                                 for off, s in zip(offs, b['posscale'])])
                pos[bone] = move if delta else move + b['pos']
            if not step:
                break
            o += step
        return pos, quat, moved

    def zero_frames(self, index):
        """[(frame number, pose)] stored in the .mdl for animations whose data lives elsewhere."""
        a = self.anims[index]
        count = a['zerocount']
        if not a['zeroindex'] or count < 1:
            return []
        poses = [self.bind() for _ in range(count)]
        o = a['offset'] + a['zeroindex']
        for i, b in enumerate(self.mdl.bones):
            if b['flags'] & SAVE_POS:
                for pos, _, moved in poses:
                    pos[i], moved[i] = vec48(self.d, o), True
                    o += 6
            if b['flags'] & (SAVE_ROT64 | SAVE_ROT32):
                read, size = (quat64, 8) if b['flags'] & SAVE_ROT64 else (quat32, 4)
                for _, quat, moved in poses:
                    quat[i], moved[i] = read(self.d, o), True
                    o += size
        return [(k * a['zerospan'], p) for k, p in enumerate(poses)]


# ---------------------------------------------------------------- poses

def qmat(q):
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def mquat(m):
    t = np.trace(m)
    if t > 0:
        s = np.sqrt(t + 1) * 2
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, s / 4]
    else:
        i = int(np.argmax(np.diag(m)))
        j, k = (i + 1) % 3, (i + 2) % 3
        s = np.sqrt(max(0.0, 1 + m[i, i] - m[j, j] - m[k, k])) * 2
        q = [0.0, 0.0, 0.0, (m[k, j] - m[j, k]) / s]
        q[i], q[j], q[k] = s / 4, (m[j, i] + m[i, j]) / s, (m[k, i] + m[i, k]) / s
    q = np.array(q)
    return q / np.linalg.norm(q)


def slerp(a, b, t):
    d = float(a @ b)
    if d < 0:
        b, d = -b, -d
    if d > 0.9995:
        q = a + (b - a) * t
    else:
        th = np.arccos(d)
        q = (np.sin((1 - t) * th) * a + np.sin(t * th) * b) / np.sin(th)
    return q / np.linalg.norm(q)


class Skeleton:
    def __init__(self, mdl):
        self.bones = mdl.bones
        self.names = [b['name'] for b in mdl.bones]
        self.parents = [b['parent'] for b in mdl.bones]
        assert all(p < i for i, p in enumerate(self.parents)), 'bones are not parent first'
        self.pos = np.array([b['pos'] for b in mdl.bones])
        self.quat = np.array([b['quat'] for b in mdl.bones])
        # where the mesh was bound (model space -> bone space); skinning uses this, not pos/quat
        self.inverse = np.array([np.vstack([b['poseToBone'], [0, 0, 0, 1]]) for b in mdl.bones])
        self.bind_global = np.linalg.inv(self.inverse)

    def find(self, name):
        for i, n in enumerate(self.names):
            if n == name or n.split('.')[-1] == name:
                return i
        raise KeyError(name)

    def bind(self):
        return self.pos.copy(), self.quat.copy()

    def globals(self, pose):
        pos, quat = pose[0], pose[1]
        out = np.zeros((len(pos), 4, 4))
        for i, p in enumerate(self.parents):
            m = np.eye(4)
            m[:3, :3], m[:3, 3] = qmat(quat[i]), pos[i]
            out[i] = m if p < 0 else out[p] @ m
        return out

    def set_global_rotation(self, pose, i, rotation):
        parent = self.parents[i]
        base = np.eye(3) if parent < 0 else self.globals(pose)[parent][:3, :3]
        pose[1][i] = mquat(base.T @ rotation)

    def retarget(self, lib, pose, onto=None, weights=None):
        """A pose of an animation file, on this skeleton (matched by bone name), over `onto`."""
        out = [a.copy() for a in (onto or self.bind())[:2]]
        index = {n: i for i, n in enumerate(self.names)}
        lib_pos, lib_quat, moved = pose
        for j, bone in enumerate(lib.mdl.bones):
            i = index.get(bone['name'])
            w = 1.0 if weights is None else float(weights[j])
            if i is None or not moved[j] or w <= 0:
                continue
            out[1][i] = slerp(out[1][i], lib_quat[j], min(w, 1.0))
            if not np.allclose(lib_pos[j], bone['pos'], atol=1e-3):
                out[0][i] = out[0][i] + (lib_pos[j] - out[0][i]) * min(w, 1.0)
        return out


def partner(name):
    for a, b in (('_L_', '_R_'), ('_LCalf', '_RCalf'), ('_LThigh', '_RThigh'), ('_LUpArm', '_RUpArm'),
                 ('_hand_L', '_hand_R'), ('_LHand', '_RHand')):
        if a in name:
            return name.replace(a, b)
        if b in name:
            return name.replace(b, a)
    return name


def mirrored(skel, pose, yaw):
    """Left and right exchanged. The bind pose is symmetric about x = 0 and faces -y; `yaw` is
    the rotation the animation has on top of that."""
    index = {n: i for i, n in enumerate(skel.names)}
    swap = [index.get(partner(n), i) for i, n in enumerate(skel.names)]
    flip = np.diag([-1.0, 1, 1, 1])
    turn = np.eye(4)
    turn[:3, :3] = yaw
    globals_ = skel.globals(pose)
    delta = [turn.T @ g @ inv for g, inv in zip(globals_, skel.inverse)]
    new = [turn @ flip @ delta[swap[i]] @ flip @ skel.bind_global[i] for i in range(len(swap))]
    pos, quat = np.zeros_like(pose[0]), np.zeros_like(pose[1])
    for i, p in enumerate(skel.parents):
        local = new[i] if p < 0 else np.linalg.inv(new[p]) @ new[i]
        pos[i], quat[i] = local[:3, 3], mquat(local[:3, :3])
    return [pos, quat]


# ---------------------------------------------------------------- procedural hands and sleeves

class Part:
    """Triangles under construction, each vertex tied to one bone."""

    def __init__(self):
        self.p, self.n, self.j, self.t = [], [], [], []

    def add(self, points, normals, tris, bone):
        base = len(self.p)
        self.p += list(points)
        self.n += list(normals)
        self.j += [bone] * len(points)
        self.t += [[base + a, base + b, base + c] for a, b, c in tris]

    def tube(self, path, radii, bone, sides=10, caps=True):
        path = [np.asarray(p, 'f8') for p in path]
        dirs = []
        for i in range(len(path)):
            d = path[min(i + 1, len(path) - 1)] - path[max(i - 1, 0)]
            dirs.append(d / np.linalg.norm(d))
        rings = list(zip(path, radii, dirs, np.zeros(len(path))))
        if caps:                                           # a rounded end: one smaller ring and a tip
            for at, d, r, sign in ((0, dirs[0], radii[0], -1), (-1, dirs[-1], radii[-1], 1)):
                extra = [(path[at] + sign * d * r * 0.7, r * 0.7, d, sign * 0.7),
                         (path[at] + sign * d * r, r * 0.02, d, sign * 1.0)]
                rings = extra[::-1] + rings if sign < 0 else rings + extra
        side = np.cross(dirs[0], [0, 0, 1] if abs(dirs[0][2]) < 0.9 else [0, 1, 0])
        side /= np.linalg.norm(side)
        points, normals = [], []
        for centre, r, d, lean in rings:
            side = side - d * (side @ d)
            side /= np.linalg.norm(side)
            up = np.cross(d, side)
            for k in range(sides):
                a = 2 * np.pi * k / sides
                out = side * np.cos(a) + up * np.sin(a)
                points.append(centre + out * r)
                n = out * np.sqrt(max(0.0, 1 - lean * lean)) + d * lean
                normals.append(n / np.linalg.norm(n))
        tris = []
        for i in range(len(rings) - 1):
            for k in range(sides):
                a, b = i * sides + k, i * sides + (k + 1) % sides
                tris += [(a, b, b + sides), (a, b + sides, a + sides)]
        self.add(points, normals, tris, bone)

    def mesh(self, material):
        n = len(self.p)
        joints, weights = np.zeros((n, 4), np.uint8), np.zeros((n, 4), 'f4')
        joints[:, 0], weights[:, 0] = self.j, 1
        return {'material': material, 'positions': np.array(self.p), 'normals': np.array(self.n),
                'uvs': np.zeros((n, 2)), 'joints': joints, 'weights': weights, 'tris': np.array(self.t)}


def arm_meshes(skel, glove, sleeve):
    """Gloved hands and sleeves over the arm bones a viewmodel carries for its (absent) arm model."""
    at = skel.bind_global[:, :3, 3]
    cloth, hand = Part(), Part()
    for side in 'RL':
        forearm, wrist = skel.find('Bip01_%s_Forearm' % side), skel.find('Bip01_%s_Hand' % side)
        along = at[wrist] - at[forearm]
        cuff = at[forearm] + along * 0.78
        cloth.tube([at[forearm] - along * 2.2, at[forearm] - along * 0.9, at[forearm], cuff],
                   [2.6, 2.3, 1.9, 1.2], forearm, 14)
        hand.tube([cuff - along * 0.05, at[wrist]], [1.05, 0.95], forearm)
        for finger in range(5):
            chain = [skel.find('Bip01_%s_Finger%d%s' % (side, finger, s)) for s in ('', '1', '2')]
            thick = 0.52 if finger == 0 else 0.42
            hand.tube([at[wrist], at[chain[0]]], [0.85, thick * 1.25], wrist)
            for a, b in zip(chain, chain[1:]):
                hand.tube([at[a], at[b]], [thick, thick * 0.94], a, 8)
            last = at[chain[2]] - at[chain[1]]
            hand.tube([at[chain[2]], at[chain[2]] + last * 0.8], [thick * 0.9, thick * 0.8], chain[2], 8)
        knuckles = [at[skel.find('Bip01_%s_Finger%d' % (side, f))] for f in (1, 2, 3, 4)]
        hand.tube(knuckles, [0.55] * 4, wrist, 8)
    return [cloth.mesh(sleeve), hand.mesh(glove)]


def fist_meshes(bone, centre, axis, towards, glove, sleeve, grip_radius=0.75, reach=34.0):
    """A closed right hand round a grip through `centre` along `axis` (pointing to the thumb
    side), its forearm running to `towards`. Model space; everything moves with `bone`."""
    centre, z = np.asarray(centre, 'f8'), np.asarray(axis, 'f8') / np.linalg.norm(axis)
    out = np.asarray(towards, 'f8') - centre
    x = out - z * (out @ z)
    x /= np.linalg.norm(x)                                   # from the grip to the palm
    y = np.cross(z, x)
    hand, cloth = Part(), Part()
    r = grip_radius + 0.38

    def round_grip(a, height, radius=r):
        return centre + (x * np.cos(a) + y * np.sin(a)) * radius + z * height

    for i, height in enumerate((1.35, 0.4, -0.55, -1.45)):    # index to little finger
        thick = 0.47 - i * 0.025
        hand.tube([round_grip(a, height - 0.12 * a) for a in np.linspace(0.3, 4.6, 9)], [thick] * 9, bone, 8)
    thumb = [round_grip(0.2, 0.9, r + 0.5), round_grip(-0.8, 1.7, r + 0.2), round_grip(-1.7, 2.1),
             round_grip(-2.4, 2.3, r - 0.1)]
    hand.tube(thumb, [0.7, 0.6, 0.48, 0.4], bone, 8)
    palm = centre + x * (r + 0.55)
    hand.tube([palm - z * 1.45, palm - z * 0.2, palm + z * 1.1], [0.75, 0.95, 0.85], bone, 12)
    wrist = centre + x * (r + 1.1) - z * 0.9
    reach_dir = np.asarray(towards, 'f8') - wrist
    reach_dir /= np.linalg.norm(reach_dir)
    hand.tube([palm - z * 0.5, wrist + reach_dir * 1.2], [1.0, 1.05], bone, 12)
    cloth.tube([wrist + reach_dir * 0.9, wrist + reach_dir * 3, wrist + reach_dir * 11, wrist + reach_dir * reach],
               [1.22, 1.45, 2.2, 2.6], bone, 14)
    return [cloth.mesh(sleeve), hand.mesh(glove)]


# ---------------------------------------------------------------- glb

def linear(rgb):
    c = np.array([(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255]) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4).tolist()


def material(name, colour=0xffffff, rough=0.7, metal=0.0, texture=None, glow=0):
    return {'name': name, 'colour': colour, 'rough': rough, 'metal': metal, 'texture': texture, 'glow': glow}


def write_glb(path, skel, meshes, clips, extras=None):
    """meshes: dicts like Part.mesh(); clips: {name: (times, [poses])}."""
    g = GLB('hideseek')
    g.j['skins'], g.j['animations'] = [], []
    nodes = g.j['nodes']

    def node_transform(i, pos, quat):
        if skel.parents[i] < 0:
            return TO_GLTF @ pos * UNIT, mquat(TO_GLTF @ qmat(quat))
        return pos * UNIT, quat / np.linalg.norm(quat)

    for i, name in enumerate(skel.names):
        t, q = node_transform(i, skel.pos[i], skel.quat[i])
        nodes.append({'name': name, 'translation': t.tolist(), 'rotation': q.tolist()})
    roots = []
    for i, p in enumerate(skel.parents):
        if p < 0:
            roots.append(i)
        else:
            nodes[p].setdefault('children', []).append(i)

    inverse = []
    for m in skel.inverse:
        out = np.eye(4)
        out[:3, :3], out[:3, 3] = m[:3, :3] @ TO_GLTF.T, m[:3, 3] * UNIT
        inverse.append(out.T.reshape(16))                 # column major
    g.j['skins'].append({'joints': list(range(len(skel.names))),
                         'inverseBindMatrices': g.accessor(np.array(inverse, 'f4'), None)})

    sampler, textures, materials, primitives = None, {}, {}, []
    for mesh in meshes:
        if not len(mesh['tris']):
            continue
        m = mesh['material']
        if m['name'] not in materials:
            pbr = {'metallicFactor': m['metal'], 'roughnessFactor': m['rough'],
                   'baseColorFactor': linear(m['colour']) + [1]}
            if m['texture']:
                if m['texture'] not in textures:
                    if sampler is None:
                        sampler = g.sampler(9729, 9987)
                    textures[m['texture']] = g.texture(Image.open(m['texture']).convert('RGB'), sampler)
                pbr['baseColorTexture'] = {'index': textures[m['texture']]}
            entry = {'name': m['name'], 'pbrMetallicRoughness': pbr}
            if m['glow']:
                entry['emissiveFactor'] = linear(m['glow'])
            materials[m['name']] = g._add('materials', entry)
        positions = mesh['positions'] @ TO_GLTF.T * UNIT
        normals = mesh['normals'] @ TO_GLTF.T
        normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9)
        four = [(0, 0), (0, 4 - mesh['joints'].shape[1])]     # glTF wants four influences
        attributes = {'POSITION': g.accessor(positions.astype('f4'), minmax=True),
                      'NORMAL': g.accessor(normals.astype('f4')),
                      'JOINTS_0': g.accessor(np.pad(mesh['joints'], four).astype(np.uint8)),
                      'WEIGHTS_0': g.accessor(np.pad(mesh['weights'], four).astype('f4'))}
        if m['texture']:
            attributes['TEXCOORD_0'] = g.accessor(mesh['uvs'].astype('f4'))
        index = mesh['tris'].reshape(-1)
        index = index.astype(np.uint16) if len(positions) < 65535 else index.astype(np.uint32)
        primitives.append({'attributes': attributes, 'material': materials[m['name']],
                           'indices': g.accessor(index, 34963)})
    g.j['meshes'].append({'primitives': primitives})
    nodes.append({'name': 'mesh', 'mesh': 0, 'skin': 0})
    nodes.append({'name': 'skeleton', 'children': roots})      # one root over the free-standing arm bones
    g.j['scenes'][0]['nodes'] = [len(nodes) - 1, len(nodes) - 2]

    # every clip drives the same bones, so that fading between clips never falls back to the bind pose
    local = {name: (times, [[node_transform(i, p[0][i], p[1][i]) for i in range(len(skel.names))]
                            for p in poses])
             for name, (times, poses) in clips.items()}
    rest = [node_transform(i, skel.pos[i], skel.quat[i]) for i in range(len(skel.names))]
    moving = {kind: [i for i in range(len(skel.names))
                     if any(not np.allclose(np.abs(f[i][kind] @ rest[i][kind]) if kind else f[i][kind],
                                            1 if kind else rest[i][kind], atol=1e-5)
                            for _, frames in local.values() for f in frames)]
              for kind in (0, 1)}
    for name, (times, frames) in local.items():
        samplers, channels = [], []
        time = g.accessor(np.asarray(times, 'f4'), None, minmax=True)
        single = None
        for kind, path_name in ((0, 'translation'), (1, 'rotation')):
            for i in moving[kind]:
                values = np.array([f[i][kind] for f in frames])
                if kind:
                    for k in range(1, len(values)):
                        if values[k] @ values[k - 1] < 0:
                            values[k] = -values[k]
                input_ = time
                if len(values) > 1 and np.allclose(values, values[0], atol=1e-6):
                    if single is None:
                        single = g.accessor(np.asarray(times[:1], 'f4'), None, minmax=True)
                    input_, values = single, values[:1]
                samplers.append({'input': input_, 'output': g.accessor(values.astype('f4'), None)})
                channels.append({'sampler': len(samplers) - 1, 'target': {'node': i, 'path': path_name}})
        if channels:
            g.j['animations'].append({'name': name, 'samplers': samplers, 'channels': channels})
    if extras:
        g.j['asset']['extras'] = extras
        g.j['scenes'][0]['extras'] = extras
    g.write(path)


# ---------------------------------------------------------------- players

FACING = np.array([[0.0, -1, 0], [1, 0, 0], [0, 0, 1]])      # bind pose faces -y, the animations +x


def qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return np.array([aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
                     aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz])


def about(axis, angle):
    axis = np.asarray(axis, 'f8') / np.linalg.norm(axis)
    return qmat(np.append(axis * np.sin(angle / 2), np.cos(angle / 2)))


def between(a, b):
    """The shortest rotation taking direction a to direction b."""
    a, b = a / np.linalg.norm(a), b / np.linalg.norm(b)
    axis = np.cross(a, b)
    if np.linalg.norm(axis) < 1e-8:
        return np.eye(3)
    return about(axis, np.arccos(np.clip(a @ b, -1, 1)))


class Player:
    def __init__(self, folder, model, library):
        base = os.path.join(folder, 'models', 'player')
        self.mdl, self.meshes = srcmodel.load_skinned(os.path.join(base, model + '.mdl'))
        self.skel = Skeleton(self.mdl)
        self.own = Anims(os.path.join(base, model + '.mdl'))
        self.lib = Anims(os.path.join(base, library + '.mdl'))
        sk = self.skel
        self.pelvis = sk.find('Bip01_Pelvis')
        self.upper = set()
        for i, p in enumerate(sk.parents):
            if sk.names[i].endswith('Bip01_Spine') or p in self.upper:
                self.upper.add(i)
        self.verts = np.concatenate([np.c_[m['positions'], np.ones(len(m['positions']))] for m in self.meshes])
        self.joints = np.concatenate([m['joints'] for m in self.meshes])
        self.weights = np.concatenate([m['weights'] for m in self.meshes])
        self.speeds = {}

    def skinned(self, pose):
        m = self.skel.globals(pose) @ self.skel.inverse
        return sum(self.weights[:, k, None] * np.einsum('nij,nj->ni', m[self.joints[:, k]], self.verts)
                   for k in range(3))[:, :3]

    def place(self, pose):
        """Over the origin, with the lowest point of the body on the floor."""
        pose[0][self.pelvis][:2] = 0
        pose[0][self.pelvis][2] -= self.skinned(pose)[:, 2].min()
        return pose

    def level(self, poses, height, amount):
        """Evens out the up and down that standing every frame on its lowest point gives:
        moves each pelvis `amount` of the way to `height`."""
        for p in poses:
            p[0][self.pelvis][2] += (height - p[0][self.pelvis][2]) * amount
        return poses

    # ---- decoded data

    def zero(self, label):
        """The stored frames of a movement sequence of the (partly absent) animation library."""
        return [self.skel.retarget(self.lib, p) for _, p in self.lib.zero_frames(self.lib.index(label))]

    def inline(self, label):
        """All frames of a sequence kept inside the model itself, root motion taken out."""
        index = self.own.index(label)
        count = self.own.anims[index]['frames']
        poses = [self.skel.retarget(self.own, self.own.pose(index, f)) for f in range(count)]
        start, end = (poses[f][0][self.pelvis][:2].copy() for f in (0, -1))
        for f, p in enumerate(poses):
            p[0][self.pelvis][:2] -= start + (end - start) * f / (count - 1)
        travel = float(np.linalg.norm(end - start)) / (count - 1) * self.own.anims[index]['fps']
        return poses, travel

    def layer(self, pose, label):
        """An additive aim layer (its middle cell) on the upper body."""
        seq = self.lib.sequences[label]
        _, (pos, quat, moved) = self.lib.zero_frames(seq['anims'][4])[0]
        out = [pose[0].copy(), pose[1].copy()]
        index = {n: i for i, n in enumerate(self.skel.names)}
        for j, bone in enumerate(self.lib.mdl.bones):
            i, w = index.get(bone['name']), min(1.0, float(seq['weights'][j]))
            if i in self.upper and moved[j] and w > 0:
                out[1][i] = qmul(out[1][i], slerp(np.array([0.0, 0, 0, 1]), quat[j], w))
        return out

    # ---- corrections and what there is no data for

    def point(self, pose, name, child, direction):
        """Swing bone `name` so that its child lies in `direction` (model space)."""
        i, c = self.skel.find(name), self.skel.find(child)
        g = self.skel.globals(pose)
        turn = between(g[c][:3, 3] - g[i][:3, 3], np.asarray(direction, 'f8'))
        self.skel.set_global_rotation(pose, i, turn @ g[i][:3, :3])

    def turn(self, pose, name, rotation):
        i = self.skel.find(name)
        self.skel.set_global_rotation(pose, i, rotation @ self.skel.globals(pose)[i][:3, :3])

    def curl(self, pose, side, angle):
        sk = self.skel
        for digit in range(5):
            for seg in ('', '1', '2'):
                i = sk.find('Bip01_%s_Finger%d%s' % (side, digit, seg))
                a = angle * (0.35 if digit == 0 else 1.0)
                # about the bone's own z; the sign that closes the hand is the same on both sides
                local = qmat(pose[1][i]) @ about([0, 0, 1], -a)
                pose[1][i] = mquat(local)

    def empty_hands(self, pose, swing=0.0, lift=0.0, reach=0.0):
        """Arms hanging by the sides and a level head, in place of the rifle stance. swing
        moves the arms in turn (+1 left forward), lift bends the elbows, reach brings both forward."""
        for side, s in (('L', 1.0), ('R', -1.0)):
            a = swing * s * 0.75 + reach
            upper = [np.sin(a), s * 0.2, -np.cos(a)]
            self.point(pose, 'Bip01_%s_UpperArm' % side, 'Bip01_%s_Forearm' % side, upper)
            b = a + 0.2 + lift * 1.35
            self.point(pose, 'Bip01_%s_Forearm' % side, 'Bip01_%s_Hand' % side, [np.sin(b), s * 0.06, -np.cos(b)])
            self.curl(pose, side, 0.35)
        head = self.skel.find('Bip01_Head')
        self.skel.set_global_rotation(pose, head, FACING @ self.skel.bind_global[head][:3, :3])
        return pose

    def stride(self, pose):
        """Which leg leads, -1..1 (+1: the right foot is ahead, so the left arm is)."""
        g = self.skel.globals(pose)
        gap = g[self.skel.find('Bip01_R_Foot')][0, 3] - g[self.skel.find('Bip01_L_Foot')][0, 3]
        return float(np.clip(gap / 28.0, -1, 1))


def cycle(keys, count):
    """Catmull-Rom through cyclic [(phase 0..1, pose)], sampled count+1 times (ends equal)."""
    n = len(keys)
    out = []
    for s in range(count + 1):
        t = (s % count) / count
        i = max(k for k in range(n) if keys[k][0] <= t + 1e-9)
        t0, t1 = keys[i][0], keys[(i + 1) % n][0] + (1 if i == n - 1 else 0)
        u = (t - t0) / (t1 - t0)
        four = [keys[(i + d) % n][1] for d in (-1, 0, 1, 2)]
        w = np.array([-u ** 3 + 2 * u ** 2 - u, 3 * u ** 3 - 5 * u ** 2 + 2,
                      -3 * u ** 3 + 4 * u ** 2 + u, u ** 3 - u ** 2]) / 2
        quats = np.array([p[1] for p in four])
        for k in (0, 2, 3):
            quats[k] *= np.where((quats[k] * quats[1]).sum(1) < 0, -1.0, 1.0)[:, None]
        quat = np.einsum('k,kij->ij', w, quats)
        quat /= np.linalg.norm(quat, axis=1, keepdims=True)
        out.append([np.einsum('k,kij->ij', w, np.array([p[0] for p in four])), quat])
    return out


def player_clips(pl, role):
    seeker = role == 'seeker'
    yaw = FACING

    def arms(pose, kind, swing=0.0, lift=0.0):
        """The upper body: the seeker's knife layer, the hider's empty hands."""
        if seeker:
            out = pl.layer(pose, {'idle': 'Idle_Aim_KNIFE', 'walk': 'Walk_Aim_KNIFE', 'run': 'Run_Aim_KNIFE',
                                  'crouch_idle': 'Crouch_Idle_Aim_KNIFE', 'crouch_walk': 'Crouch_Walk_Aim_KNIFE',
                                  'jump': 'Idle_Aim_KNIFE'}[kind])
            pl.curl(out, 'R', 1.15)
            pl.curl(out, 'L', 0.4)
            return out
        return pl.empty_hands(pose, swing, lift)

    def mirror(p):
        return mirrored(pl.skel, p, yaw)

    clips = {}

    if seeker:
        a, b, c = [pl.place(arms(p, 'idle')) for p in pl.zero('Idle_lower')]
        clips['idle'] = ([0, 0.9, 1.8, 2.7, 3.6], [a, b, c, b, a])
    else:
        # the stored standing frames with the rifle taken out of the hands, and a slow breath
        stand = pl.zero('Idle_lower')[0]
        poses = []
        for breath in (0.0, 1.0, 0.0):
            p = pl.empty_hands([stand[0].copy(), stand[1].copy()], reach=0.03 * breath)
            pl.turn(p, 'Bip01_Spine2', about([0, 1, 0], -0.03 * breath))
            poses.append(pl.place(p))
        clips['idle'] = ([0, 1.6, 3.2], poses)

    walk, travel = pl.inline('testWalkN')
    out = []
    for p in walk:
        out.append(pl.place(arms(p, 'walk', swing=pl.stride(p) * -0.5 if not seeker else 0.0)))
    pl.level(out, np.mean([p[0][pl.pelvis][2] for p in out]), 0.5)
    fps = pl.own.anims[pl.own.index('testWalkN')]['fps']
    clips['walk'] = ([f / fps for f in range(len(out))], out)
    pl.speeds['walk'] = travel

    # run: the two stored frames are the passing poses; the long strides between them come from
    # the walk's widest frame, opened up further
    lean = about([0, 1, 0], 0.12)
    passing = pl.zero('Run_lower')
    for p in passing:
        pl.turn(p, 'Bip01_Spine', lean)
    wide = pl.zero('walk_lower')[1]
    stride = [wide[0].copy(), wide[1].copy()]
    pl.turn(stride, 'Bip01_R_Thigh', about([0, 1, 0], -0.16))
    pl.turn(stride, 'Bip01_L_Thigh', about([0, 1, 0], 0.16))
    pl.turn(stride, 'Bip01_L_Calf', about([0, 1, 0], 0.3))
    pl.turn(stride, 'Bip01_Spine', lean)
    keys = [(0.0, passing[0]), (0.25, stride), (0.5, passing[1]), (0.75, mirror(stride))]
    keys = [(t, arms(p, 'run', swing=(0, -0.9, 0, 0.9)[i], lift=0.8)) for i, (t, p) in enumerate(keys)]
    stance = np.mean([pl.place([k[1][0].copy(), k[1][1].copy()])[0][pl.pelvis][2] for k in keys[::2]])
    poses = pl.level([pl.place(p) for p in cycle(keys, 20)], stance, 0.86)
    seconds = (pl.lib.anims[pl.lib.index('Run_lower')]['frames'] - 1) / 30
    clips['run'] = ([seconds * k / 20 for k in range(21)], poses)
    pl.speeds['run'] = pl.lib.speed(pl.lib.index('Run_lower'))

    low = [pl.place(arms(p, 'crouch_idle')) for p in pl.zero('Crouch_Idle_Lower')]
    clips['crouch_idle'] = ([0, 1.0, 2.0, 3.0, 4.0], [low[0], low[1], low[2], low[1], low[0]])

    contact, swinging = pl.zero('Crouch_walk_lower')
    keys = [(0.0, contact), (0.27, swinging), (0.5, mirror(contact)), (0.77, mirror(swinging))]
    keys = [(t, arms(p, 'crouch_walk', swing=(-0.35, 0, 0.35, 0)[i], lift=0.3)) for i, (t, p) in enumerate(keys)]
    poses = [pl.place(p) for p in cycle(keys, 24)]
    index = pl.lib.index('Crouch_walk_lower')
    seconds = (pl.lib.anims[index]['frames'] - 1) / 30
    clips['crouch_walk'] = ([seconds * k / 24 for k in range(25)], poses)
    pl.speeds['crouch_walk'] = pl.lib.speed(index)

    # jump: take off and tuck. The origin is the bottom of the hull, which leaves the ground, so
    # the body stays near standing height and the legs move under it
    stand = pl.place(pl.zero('Idle_lower')[0])[0][pl.pelvis][2]
    air = [pl.place(arms(p, 'jump', lift=0.5)) for p in pl.zero('jump_lower')]
    for p in air:
        p[0][pl.pelvis][2] = np.clip(p[0][pl.pelvis][2], stand - 2.0, stand + 1.0)
    clips['jump'] = ([0, 0.28], air)
    return clips


# flat colours per part of the body; the models come without their textures
LOOKS = {
    'hider': {'head': 0x34302b, 'skin': 0xb98a6c, 'upperbody': 0x6e5a3a, 'lowerbody': 0x49503a,
              'gloves': 0x2b2723, 'boots': 0x2a231c},
    'seeker': {'head': 0x273245, 'skin': 0xb98a6c, 'upperbody': 0x2f4060, 'lowerbody': 0x252d40,
               'visor': 0x0b1220, 'gloves': 0x15171b, 'boots': 0x141518},
}


def coloured(pl, role):
    """Split the meshes by body part and give each a material."""
    looks = LOOKS[role]
    names = [n.split('Bip01_')[-1] for n in pl.skel.names]
    out = {}
    for mesh in pl.meshes:
        base = mesh['material'].lower().split('_')[-1]
        dominant = mesh['joints'][np.arange(len(mesh['joints'])), mesh['weights'].argmax(1)]
        parts = {}
        for tri in mesh['tris']:
            bones = [names[dominant[v]] for v in tri]
            bone = max(set(bones), key=bones.count)
            part = base
            if 'Hand' in bone or 'Finger' in bone:
                part = 'gloves'
            elif 'Foot' in bone or 'Toe' in bone:
                part = 'boots'
            elif base == 'head':
                x, y, z = mesh['positions'][tri].mean(0)
                if abs(x) < 2.3 and y < -2.2 and 66.3 < z < 68.6:   # the eyes, seen through the mask
                    part = 'skin'
            parts.setdefault(part, []).append(tri)
        for part, tris in parts.items():
            used, inverse = np.unique(np.array(tris), return_inverse=True)
            piece = {k: mesh[k][used] for k in ('positions', 'normals', 'uvs', 'joints', 'weights')}
            piece['tris'] = inverse.reshape(-1, 3)
            rough, metal = (0.15, 0.4) if part == 'visor' else (0.85, 0.0)
            piece['material'] = material(part, looks.get(part, 0x777777), rough, metal)
            out.setdefault(part, []).append(piece)
    merged = []
    for pieces in out.values():
        base = 0
        one = {k: np.concatenate([p[k] for p in pieces]) for k in ('positions', 'normals', 'uvs', 'joints', 'weights')}
        tris = []
        for p in pieces:
            tris.append(p['tris'] + base)
            base += len(p['positions'])
        one['tris'], one['material'] = np.concatenate(tris), pieces[0]['material']
        merged.append(one)
    return merged


def held_knife(pl, assets):
    """The seeker's knife in his right fist, moving with the hand."""
    sk = pl.skel
    at = sk.bind_global[:, :3, 3]
    hand = sk.find('Bip01_R_Hand')
    index, little = (at[sk.find('Bip01_R_Finger%d' % f)] for f in (1, 4))
    axis = index - little
    axis /= np.linalg.norm(axis)
    fingers = (index + little) / 2
    along = fingers - at[hand]
    normal = np.cross(axis, along)
    normal /= np.linalg.norm(normal)
    centre = at[hand] + along * 0.8 - np.array([0, 0, 0.6])
    basis = np.array([normal, np.cross(axis, normal), axis]).T          # knife x, y, z in model space
    out = []
    for piece in knife_pieces(assets, 'knife_ct'):
        piece['positions'] = (piece['positions'] - KNIVES['knife_ct']['grip']) @ basis.T + centre
        piece['normals'] = piece['normals'] @ basis.T
        piece['joints'] = np.zeros((len(piece['positions']), 4), np.uint8)
        piece['joints'][:, 0] = hand
        piece['weights'] = np.tile(np.array([1.0, 0, 0, 0], 'f4'), (len(piece['positions']), 1))
        out.append(piece)
    return out


def export_player(assets, out, role):
    folder = os.path.join(assets, 'items', 'player', role)
    model, library = ('tm_phoenix', 't_animations') if role == 'hider' else ('ctm_gign', 'ct_animations')
    pl = Player(folder, model, library)
    clips = player_clips(pl, role)
    meshes = coloured(pl, role)
    if role == 'seeker':
        meshes += held_knife(pl, assets)
    write_glb(os.path.join(out, role + '.glb'), pl.skel, meshes, clips,
              {'speeds': {k: round(v, 1) for k, v in pl.speeds.items()}})
    return clips, pl


# ---------------------------------------------------------------- viewmodels

# guard: heights (model z) between grip and blade; grip: where the fist closes
KNIVES = {
    'knife_ct': {'model': 'v_knife_default_ct', 'guard': (0.35, 1.45), 'grip': np.array([0.0, 0, -2.2]),
                 'steel': 0xc3cbd3, 'handle': 0x1c1e22, 'sleeve': 0x2b364c, 'glove': 0x202329},
    'knife_t': {'model': 'v_knife_default_t', 'guard': (1.15, 2.0), 'grip': np.array([0.0, 0, -1.6]),
                'steel': 0xb4bcc4, 'handle': 0x6a4327, 'sleeve': 0x5d5138, 'glove': 0x35291f},
}


def split(mesh, pick):
    """Divide a mesh by pick(triangle centroid) -> material."""
    parts = {}
    for tri in mesh['tris']:
        m = pick(mesh['positions'][tri].mean(0))
        parts.setdefault(m['name'], (m, []))[1].append(tri)
    out = []
    for m, tris in parts.values():
        used, inverse = np.unique(np.array(tris), return_inverse=True)
        piece = {k: mesh[k][used] for k in ('positions', 'normals', 'uvs', 'joints', 'weights')}
        piece['tris'], piece['material'] = inverse.reshape(-1, 3), m
        out.append(piece)
    return out


def item_model(assets, item, model):
    return os.path.join(assets, 'items', item, 'models', 'weapons', model + '.mdl')


def knife_pieces(assets, knife):
    k = KNIVES[knife]
    _, meshes = srcmodel.load_skinned(item_model(assets, knife, k['model']))
    steel = material('blade steel', k['steel'], 0.28, 0.85)
    guard = material('guard', 0x565b62, 0.4, 0.8)
    handle = material('grip', k['handle'], 0.75, 0.05)
    low, high = k['guard']
    return [p for m in meshes for p in
            split(m, lambda c: handle if c[2] < low else guard if c[2] < high else steel)]


def look_along(z, flat):
    """Rotation whose z axis is `z` and whose x axis is as near `flat` as it can be."""
    z = np.asarray(z, 'f8') / np.linalg.norm(z)
    x = np.asarray(flat, 'f8') - z * (z @ np.asarray(flat, 'f8'))
    x /= np.linalg.norm(x)
    return np.array([x, np.cross(z, x), z]).T


def set_bind(skel, i, rotation, origin):
    """Re-bind bone i (and give it that rest transform) so its geometry sits at rotation/origin."""
    m = np.eye(4)
    m[:3, :3], m[:3, 3] = rotation, origin
    parent = skel.parents[i]
    local = m if parent < 0 else np.linalg.inv(skel.bind_global[parent]) @ m
    skel.pos[i], skel.quat[i] = local[:3, 3], mquat(local[:3, :3])
    skel.bind_global[i], skel.inverse[i] = m, np.linalg.inv(m)


def moved_mesh(mesh, rotation, origin, pivot=(0, 0, 0), scale=1.0):
    mesh['positions'] = (mesh['positions'] - pivot) * scale @ rotation.T + origin
    mesh['normals'] = mesh['normals'] @ rotation.T
    return mesh


def export_knife(assets, out, knife):
    """No animation file: the knife is put in a ready pose in view space, with a fist round it.
    web/js/viewmodel.js moves it."""
    k = KNIVES[knife]
    mdl, _ = srcmodel.load_skinned(item_model(assets, knife, k['model']))
    skel = Skeleton(mdl)
    bone = skel.find('knife')
    target = np.array([13.5, -5.2, -5.6])                    # grip: forward, right, below the eye
    rotation = look_along([0.5, 0.3, 0.8], [-0.55, 0.85, 0])  # blade up, forward, inwards
    origin = target - rotation @ k['grip']
    set_bind(skel, bone, rotation, origin)
    meshes = []
    for piece in knife_pieces(assets, knife):
        piece['joints'] = np.where(piece['weights'] > 0, bone, 0).astype(np.uint8)
        meshes.append(moved_mesh(piece, rotation, origin))
    meshes += fist_meshes(bone, target, rotation[:, 2], [5.0, -10.5, -13.0],
                          material('gloves', k['glove'], 0.85), material('sleeve', k['sleeve'], 0.9))
    write_glb(os.path.join(out, knife + '.glb'), skel, meshes, {},
              {'pivot': (TO_GLTF @ target * UNIT).round(4).tolist()})


def export_bumpmine(assets, out):
    """A world model: held flat on an open hand."""
    mdl, meshes = srcmodel.load_skinned(item_model(assets, 'boost_pad', 'w_eq_bumpmine'))
    skel = Skeleton(mdl)
    bone = int(meshes[0]['joints'][0, 0])
    target = np.array([15.0, -4.4, -4.6])
    rotation = about([0, 1, 0], -0.55) @ about([0, 0, 1], 0.5)      # top tipped towards the eye
    scale = 0.62
    body = material('mine body', 0x3a3f45, 0.55, 0.5)
    arms = material('mine arms', 0xd9791f, 0.5, 0.4)
    pieces = [p for m in meshes for p in split(m, lambda c: arms if c[2] > 3.1 else body)]
    set_bind(skel, bone, rotation, target)
    pieces = [moved_mesh(p, rotation, target, scale=scale) for p in pieces]
    for p in pieces:
        p['joints'] = np.where(p['weights'] > 0, bone, 0).astype(np.uint8)
    glove = material('gloves', 0x25282d, 0.85)
    sleeve = material('sleeve', 0x47503c, 0.9)
    hand, cloth = Part(), Part()

    def local(x, y, z):                                      # in the mine's own frame
        return target + rotation @ (np.array([x, y, z], 'f8') * scale)

    hand.tube([local(-3.5, -2.0, -1.0), local(0.5, -1.2, -1.0)], [1.25, 1.35], bone, 12)
    for side, reach in ((1.4, 5.4), (-0.2, 5.9), (-1.8, 5.8), (-3.4, 5.0)):
        hand.tube([local(-2.0, side * 0.6 - 0.6, -1.1), local(3.0, side, -1.0), local(reach, side, -0.3),
                   local(reach + 0.3, side, 2.0)], [0.6, 0.6, 0.55, 0.5], bone, 8)
    hand.tube([local(-2.5, -3.0, -0.9), local(0.0, -5.4, -0.2), local(1.5, -5.9, 1.8)], [0.8, 0.68, 0.55], bone, 8)
    wrist = local(-4.5, -2.0, -1.2)
    towards = np.array([5.0, -10.5, -14.0]) - wrist
    towards /= np.linalg.norm(towards)
    hand.tube([local(-3.2, -2.0, -1.1), wrist + towards * 1.2], [1.2, 1.1], bone, 12)
    cloth.tube([wrist + towards * 0.9, wrist + towards * 3, wrist + towards * 11, wrist + towards * 34],
               [1.25, 1.45, 2.2, 2.6], bone, 14)
    write_glb(os.path.join(out, 'bumpmine.glb'), skel, pieces + [hand.mesh(glove), cloth.mesh(sleeve)], {},
              {'pivot': (TO_GLTF @ target * UNIT).round(4).tolist()})


def export_animated(assets, out, name, item, model, texture, looks, sleeve):
    """Taser and healthshot: their own animations (from the .ani), our hands on their arm bones."""
    path = item_model(assets, item, model)
    mdl, meshes = srcmodel.load_skinned(path)
    skel = Skeleton(mdl)
    anims = Anims(path)
    png = os.path.join(assets, 'items', item, 'textures', texture)
    for mesh in meshes:
        look = looks.get(mesh['material'])
        mesh['material'] = look or material(mesh['material'], 0xffffff, 0.5, 0.15,
                                            png if os.path.exists(png) else None)
    meshes += arm_meshes(skel, material('gloves', 0x3a4048, 0.8), material('sleeve', sleeve, 0.9))
    clips = {}
    for label in anims.sequences:
        index = anims.index(label)
        a = anims.anims[index]
        frames = [anims.pose(index, f) for f in range(a['frames'])]
        if any(p is None for p in frames):
            print('  %s: no data for %s (.ani missing)' % (name, label))
            continue
        clips[label] = ([f / a['fps'] for f in range(len(frames))], [skel.retarget(anims, p) for p in frames])
    write_glb(os.path.join(out, name + '.glb'), skel, meshes, clips)
    return clips, skel


def main(assets=os.path.join(ROOT, 'maps_src', 'cs', 'assets'), out=os.path.join(ROOT, 'web', 'models')):
    os.makedirs(out, exist_ok=True)
    for knife in KNIVES:
        export_knife(assets, out, knife)
    export_bumpmine(assets, out)
    export_animated(assets, out, 'taser', 'zeus', 'v_eq_taser', 'taser.png',
                    {'taser_meter': material('taser_meter', 0x2bd66a, 0.3, 0.0, glow=0x1d8f47)}, 0x2b364c)
    export_animated(assets, out, 'healthshot', 'health_shot', 'v_healthshot', 'health_shot.png', {}, 0x5d5138)
    for role in ('hider', 'seeker'):
        export_player(assets, out, role)
    for name in sorted(os.listdir(out)):
        print('%-16s %6d KB' % (name, os.path.getsize(os.path.join(out, name)) // 1024))


if __name__ == '__main__':
    main(*sys.argv[1:])
