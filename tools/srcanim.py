"""Source engine (CS:GO, MDL v44-49) animation decoder: sequences, animations, events, $includemodel.

API (all positions in Source units, quaternions x y z w, Source model space: +x forward, +y left, +z up)

    m = srcanim.load('game/csgo/models/weapons/v_knife_default_ct.mdl')     # a "virtual model"
    m.bones                  [{'name', 'parent', 'pos', 'quat', 'rot', 'posscale', 'rotscale', 'poseToBone',
                               'flags', 'proctype', 'proc'}] of the main file (parents come first)
    m.sequences              [Sequence] merged like CStudioHdr: the main file's, then each $includemodel's
                             (a later file only adds sequences of new names, or replaces STUDIO_OVERRIDE ones)
    m.sequence('idle')       a Sequence by label (case-insensitive), or None
    m.by_activity('ACT_VM_IDLE')       [Sequence] with that activity (choose among them with pick_weighted)
    m.pose(seq, frame, params=None)    (pos Nx3, quat Nx4): bone transforms local to their parents, on the
                             main file's bones; frame is a float (interpolated like Source); params maps
                             pose parameter name -> value for blended sequences (default: each param's 0)
    m.pose_at_cycle(seq, cycle, params=None)
    m.bind()                 (pos, quat) of the main file's bones
    m.world(pos, quat)       N x 4 x 4 model-space bone matrices (procedural bones are applied:
                             quaternion interpolation, aim-at-bone, CS:GO twist bones; jiggle bones stay put)
    srcanim.add_delta(base, delta, weight)    a delta (additive) pose layered on a base pose, as Source does

    Sequence: label, activity (name, '' if none), actweight, flags, looping, fps, frames, duration (s),
              fadein, fadeout (s), events [Event], blend grid (anims), params, weights (per bone of the
              file the sequence is in), autolayers, activity_modifiers, nextseq, model (the file it is in)
    Event:    cycle (0..1), name (e.g. 'AE_CL_PLAYSOUND', or the old numeric id as text), event (number),
              type, options (e.g. the sound name)

How Source does it (studio.h / bone_setup.cpp of the 2013 SDK, CS:GO additions noted):
  - mstudioseqdesc_t (212 bytes) names the animations of its blend grid (groupsize[0] x groupsize[1]).
  - mstudioanimdesc_t (100 bytes): fps, numframes, flags; data at (animblock, animindex) or, when
    sectionframes != 0, per section; block 0 is the .mdl (offset from the animdesc), block k > 0 is the .ani
    file at animblock[k].datastart. The last frame of a sectioned animation is a section of its own.
  - mstudioanim_t: per animated bone, flags RAWPOS (Vector48), RAWROT (Quaternion48), RAWROT2
    (Quaternion64), ANIMPOS / ANIMROT (three run-length streams of shorts, times posscale / rotscale,
    added to the bone's pos / rot unless the bone's DELTA flag is set). Bones without data: bind pose, or
    zero for a delta animation.
  - CS:GO STUDIO_FRAMEANIM animations (mstudio_frame_anim_t): per-bone flags, constants then whole frames.
  - With $includemodel, an animation decodes on the bones of the file it is in and reaches the main
    model's bones by name; main-model bones it does not name keep the main bind pose.
"""
import os
import struct

import numpy as np

# ------------------------------------------------------------------ constants (studio.h)
STUDIO_LOOPING, STUDIO_SNAP, STUDIO_DELTA, STUDIO_AUTOPLAY, STUDIO_POST = 0x1, 0x2, 0x4, 0x8, 0x10
STUDIO_ALLZEROS, STUDIO_FRAMEANIM, STUDIO_CYCLEPOSE, STUDIO_REALTIME = 0x20, 0x40, 0x80, 0x100
STUDIO_LOCAL, STUDIO_HIDDEN, STUDIO_OVERRIDE, STUDIO_ACTIVITY, STUDIO_EVENT = 0x200, 0x400, 0x800, 0x1000, 0x2000
STUDIO_WORLD, STUDIO_NOFORCELOOP, STUDIO_EVENT_CLIENT = 0x4000, 0x8000, 0x10000

ANIM_RAWPOS, ANIM_RAWROT, ANIM_ANIMPOS, ANIM_ANIMROT, ANIM_DELTA, ANIM_RAWROT2 = 0x1, 0x2, 0x4, 0x8, 0x10, 0x20

PROC_AXISINTERP, PROC_QUATINTERP, PROC_AIMATBONE, PROC_AIMATATTACH, PROC_JIGGLE = 1, 2, 3, 4, 5
PROC_TWIST_MASTER, PROC_TWIST_SLAVE = 6, 7

AE_TYPE_NEWEVENTSYSTEM = 0x400
OLD_EVENTS = {5004: 'CL_EVENT_SOUND', 5001: 'CL_EVENT_MUZZLEFLASH0', 5011: 'CL_EVENT_MUZZLEFLASH1',
              5021: 'CL_EVENT_MUZZLEFLASH2', 5031: 'CL_EVENT_MUZZLEFLASH3', 6001: 'CL_EVENT_EJECTBRASS1',
              6004: 'CL_EVENT_SPRITEGROUP_CREATE', 3001: 'CL_EVENT_DISPATCHEFFECT0', 1004: 'SCRIPT_EVENT_SOUND',
              1100: 'SCRIPT_EVENT_SOUND_VOICE'}


def _i(d, off, n=1):
    v = struct.unpack_from('<%di' % n, d, off)
    return v[0] if n == 1 else v


def _f(d, off, n=1):
    v = struct.unpack_from('<%df' % n, d, off)
    return v[0] if n == 1 else np.array(v, 'f8')


def _s(d, off):
    end = d.index(b'\0', off)
    return d[off:end].decode('utf-8', 'replace')


# ------------------------------------------------------------------ compressed values

def _w(x, y, z, neg):
    w = np.sqrt(max(0.0, 1.0 - x * x - y * y - z * z))
    return np.array([x, y, z, -w if neg else w])


def quat48(d, o):
    x, y, z = struct.unpack_from('<3H', d, o)
    return _w((x - 32768) / 32768.0, (y - 32768) / 32768.0, ((z & 0x7fff) - 16384) / 16384.0, z >> 15)


def quat64(d, o):
    v = struct.unpack_from('<Q', d, o)[0]
    x, y, z = ((v >> s) & 0x1fffff for s in (0, 21, 42))
    return _w((x - 1048576) / 1048576.5, (y - 1048576) / 1048576.5, (z - 1048576) / 1048576.5, v >> 63)


def quat48s(d, o):
    """CS:GO Quaternion48S: three 15-bit components; the top bits of the first two give the index
    (a << 1 | b) of the first stored component, the others follow it and the fourth (the largest, dropped)
    is rebuilt, its sign in the top bit of the third."""
    a, b, c = struct.unpack_from('<3H', d, o)
    first = ((a >> 15) << 1) | (b >> 15)
    q = np.zeros(4)
    for k, v in enumerate((a, b, c)):
        q[(first + k) % 4] = ((v & 0x7fff) - 16384) / 23168.0
    big = np.sqrt(max(0.0, 1.0 - (q * q).sum()))
    q[(first + 3) % 4] = -big if c >> 15 else big
    return q


def vec48(d, o):
    return np.frombuffer(d, '<f2', 3, o).astype('f8')


def euler_quat(a):
    """AngleQuaternion(RadianEuler) of mathlib."""
    sr, cr = np.sin(a[0] * 0.5), np.cos(a[0] * 0.5)
    sp, cp = np.sin(a[1] * 0.5), np.cos(a[1] * 0.5)
    sy, cy = np.sin(a[2] * 0.5), np.cos(a[2] * 0.5)
    return np.array([sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy,
                     cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy])


def anim_value(d, off, frame):
    """ExtractAnimValue: value of a run-length stream at an integer frame (raw short)."""
    k = frame
    valid, total = d[off], d[off + 1]
    while total <= k:
        k -= total
        off += (valid + 1) * 2
        valid, total = d[off], d[off + 1]
        if total == 0:
            return 0
    return struct.unpack_from('<h', d, off + 2 * (k + 1 if valid > k else valid))[0]


# ------------------------------------------------------------------ quaternion helpers

def qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return np.array([aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
                     aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz])


def qconj(q):
    return np.array([-q[0], -q[1], -q[2], q[3]])


def qmat(q):
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def mquat(m):
    t = m[0, 0] + m[1, 1] + m[2, 2]
    if t > 0:
        s = np.sqrt(t + 1.0) * 2
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, s / 4]
    else:
        i = int(np.argmax([m[0, 0], m[1, 1], m[2, 2]]))
        j, k = (i + 1) % 3, (i + 2) % 3
        s = np.sqrt(max(0.0, 1 + m[i, i] - m[j, j] - m[k, k])) * 2
        q = [0.0, 0.0, 0.0, (m[k, j] - m[j, k]) / s]
        q[i], q[j], q[k] = s / 4, (m[j, i] + m[i, j]) / s, (m[k, i] + m[i, k]) / s
    q = np.array(q)
    return q / np.linalg.norm(q)


def qalign(p, q):
    """q or -q, whichever is closer to p (QuaternionAlign)."""
    return -q if float(p @ q) < 0 else q


def qslerp(p, q, t):
    """QuaternionSlerp (aligned)."""
    q = qalign(p, q)
    c = float(p @ q)
    if c > 0.9999:
        r = p * (1 - t) + q * t
    else:
        om = np.arccos(min(1.0, c))
        r = (np.sin((1 - t) * om) * p + np.sin(t * om) * q) / np.sin(om)
    return r / np.linalg.norm(r)


def qblend(p, q, t):
    """QuaternionBlend: normalised linear blend (what CalcBoneQuaternion uses between frames)."""
    q = qalign(p, q)
    r = p * (1 - t) + q * t
    return r / np.linalg.norm(r)


def qscale(q, t):
    """QuaternionScale: the rotation scaled by t."""
    r = np.sqrt(q[0] ** 2 + q[1] ** 2 + q[2] ** 2)
    if r < 1e-9:
        return np.array([0.0, 0.0, 0.0, 1.0])
    sr = min(r, 1.0)
    a = np.arcsin(sr) * t
    s = np.sin(a) / sr
    w = np.cos(a) * (1 if q[3] >= 0 else -1)
    return np.array([q[0] * s, q[1] * s, q[2] * s, w])


def add_delta(base, delta, weight=1.0):
    """SlerpBones with a STUDIO_DELTA sequence: q = q_base * scale(q_delta, w); pos += w * delta."""
    pos, quat = base[0].copy(), base[1].copy()
    for i in range(len(pos)):
        quat[i] = qmul(quat[i], qscale(delta[1][i], weight))
        quat[i] /= np.linalg.norm(quat[i])
        pos[i] = pos[i] + delta[0][i] * weight
    return pos, quat


def matrix(pos, quat):
    m = np.eye(4)
    m[:3, :3], m[:3, 3] = qmat(quat), pos
    return m


# ------------------------------------------------------------------ files

class Event:
    def __init__(self, cycle, event, type_, options, name):
        self.cycle, self.event, self.type, self.options, self.name = cycle, event, type_, options, name

    def __repr__(self):
        return 'Event(%.3f %s %r)' % (self.cycle, self.name, self.options)


class Sequence:
    def __repr__(self):
        return 'Sequence(%r %s frames=%d fps=%g%s)' % (self.label, self.activity or '-', self.frames, self.fps,
                                                       ' loop' if self.looping else '')


class File:
    """One .mdl (with its .ani): bones, animations, local sequences, pose parameters, includes."""

    def __init__(self, path):
        with open(path, 'rb') as f:
            d = self.d = f.read()
        if d[:4] != b'IDST':
            raise ValueError('%s: not a studio model' % path)
        self.path, self.version = path, _i(d, 4)
        if not 44 <= self.version <= 49:
            raise ValueError('%s: version %d' % (path, self.version))
        self.name = _s(d, 12)
        ani = path[:-4] + '.ani'
        self.ani = open(ani, 'rb').read() if os.path.exists(ani) else None
        nblocks, boff = _i(d, 352, 2)
        self.animblocks = [_i(d, boff + k * 8, 2) for k in range(nblocks)]
        self.bones = self._bones()
        self.bone_index = {b['name'].lower(): k for k, b in enumerate(self.bones)}
        self.attachments = self._attachments()
        self.poseparams = self._poseparams()
        self.includes = [_s(d, o + _i(d, o + 4)) for o in
                         (_i(d, 340) + k * 8 for k in range(_i(d, 336)))]
        self.anims = [self._animdesc(_i(d, 184) + k * 100) for k in range(_i(d, 180))]
        self.sequences = [self._seqdesc(_i(d, 192) + k * 212, k) for k in range(_i(d, 188))]

    # bones -----------------------------------------------------------------
    def _bones(self):
        d = self.d
        n, off = _i(d, 156, 2)
        out = []
        for k in range(n):
            o = off + k * 216
            b = {'name': _s(d, o + _i(d, o)), 'parent': _i(d, o + 4),
                 'pos': _f(d, o + 32, 3), 'quat': _f(d, o + 44, 4), 'rot': _f(d, o + 60, 3),
                 'posscale': _f(d, o + 72, 3), 'rotscale': _f(d, o + 84, 3),
                 'poseToBone': _f(d, o + 96, 12).reshape(3, 4), 'qalignment': _f(d, o + 144, 4),
                 'flags': _i(d, o + 160), 'proctype': _i(d, o + 164), 'proc': None}
            if b['proctype'] and _i(d, o + 168):
                b['proc'] = self._proc(b['proctype'], o + _i(d, o + 168))
            out.append(b)
        return out

    def _proc(self, kind, o):
        d = self.d
        if kind == PROC_QUATINTERP:
            control, ntrig, toff = _i(d, o, 3)
            trig = []
            for k in range(ntrig):
                t = o + toff + k * 48
                trig.append({'inv_tolerance': _f(d, t), 'trigger': _f(d, t + 4, 4), 'pos': _f(d, t + 20, 3),
                             'quat': _f(d, t + 32, 4)})
            return {'control': control, 'triggers': trig}
        if kind in (PROC_AIMATBONE, PROC_AIMATATTACH):
            parent, aim = _i(d, o, 2)
            return {'parent': parent, 'aim': aim, 'aimvector': _f(d, o + 8, 3), 'upvector': _f(d, o + 20, 3),
                    'basepos': _f(d, o + 32, 3)}
        if kind in (PROC_TWIST_MASTER, PROC_TWIST_SLAVE):
            ntarget, toff = _i(d, o + 36, 2)
            targets = []
            for k in range(ntarget):
                t = o + toff + k * 36
                targets.append({'bone': _i(d, t), 'weight': _f(d, t + 4), 'base_translate': _f(d, t + 8, 3),
                                'base_rotation': _f(d, t + 20, 4)})
            return {'inverse': bool(d[o]), 'up': _f(d, o + 4, 3), 'parent': _i(d, o + 16),
                    'base_inv': _f(d, o + 20, 4), 'targets': targets}
        if kind == PROC_AXISINTERP:
            return {'control': _i(d, o), 'axis': _i(d, o + 4)}
        return {}

    def _attachments(self):
        d = self.d
        n, off = _i(d, 240, 2)
        out = []
        for k in range(n):
            o = off + k * 92
            out.append({'name': _s(d, o + _i(d, o)), 'bone': _i(d, o + 8),
                        'local': _f(d, o + 12, 12).reshape(3, 4)})
        return out

    def _poseparams(self):
        d = self.d
        n, off = _i(d, 300, 2)
        out = []
        for k in range(n):
            o = off + k * 20
            out.append({'name': _s(d, o + _i(d, o)), 'flags': _i(d, o + 4), 'start': _f(d, o + 8),
                        'end': _f(d, o + 12), 'loop': _f(d, o + 16)})
        return out

    # animations ------------------------------------------------------------
    def _animdesc(self, o):
        d = self.d
        return {'offset': o, 'name': _s(d, o + _i(d, o + 4)), 'fps': _f(d, o + 8), 'flags': _i(d, o + 12),
                'frames': _i(d, o + 16), 'nmovements': _i(d, o + 20), 'movementindex': _i(d, o + 24),
                'block': _i(d, o + 52), 'index': _i(d, o + 56),
                'sectionindex': _i(d, o + 80), 'sectionframes': _i(d, o + 84),
                'zerospan': struct.unpack_from('<h', d, o + 88)[0],
                'zerocount': struct.unpack_from('<h', d, o + 90)[0], 'zeroindex': _i(d, o + 92)}

    def _data(self, a, frame):
        """(bytes, offset, frame within the section) of an animation's data, or None."""
        block, index = a['block'], a['index']
        if a['sectionframes']:
            if a['frames'] > a['sectionframes'] and frame == a['frames'] - 1:
                section, frame = a['frames'] // a['sectionframes'] + 1, 0
            else:
                section = frame // a['sectionframes']
                frame -= section * a['sectionframes']
            block, index = _i(self.d, a['offset'] + a['sectionindex'] + section * 8, 2)
        if block == -1:
            return None
        if block == 0:
            return self.d, a['offset'] + index, frame
        if self.ani is None or block >= len(self.animblocks):
            return None
        return self.ani, self.animblocks[block][0] + index, frame

    def anim_frame(self, k, frame):
        """(pos, quat, set) of animation k at an integer frame, on this file's bones. `set` marks bones the
        animation stores; the others are bind pose (or zero, for a delta animation)."""
        a = self.anims[k]
        frame = int(min(max(frame, 0), max(a['frames'] - 1, 0)))
        n = len(self.bones)
        delta = a['flags'] & STUDIO_DELTA
        if delta:
            pos, quat = np.zeros((n, 3)), np.tile([0.0, 0.0, 0.0, 1.0], (n, 1))
        else:
            pos = np.array([b['pos'] for b in self.bones])
            quat = np.array([b['quat'] for b in self.bones])
        got = np.zeros(n, bool)
        if a['flags'] & STUDIO_ALLZEROS:
            return pos, quat, got
        src = self._data(a, frame)
        if src is None:
            raise ValueError('%s: data of animation %s is not available' % (self.path, a['name']))
        d, o, f = src
        if a['flags'] & STUDIO_FRAMEANIM:
            self._frame_anim(d, o, f, pos, quat, got)
        else:
            self._rle_anim(d, o, f, pos, quat, got)
        return pos, quat, got

    def _rle_anim(self, d, o, frame, pos, quat, got):
        n = len(self.bones)
        while True:
            bone, flags, nxt = struct.unpack_from('<BBh', d, o)
            if bone >= n:
                break
            b, p = self.bones[bone], o + 4
            got[bone] = True
            bdelta = flags & ANIM_DELTA
            if flags & ANIM_RAWROT:
                quat[bone] = quat48(d, p)
            elif flags & ANIM_RAWROT2:
                quat[bone] = quat64(d, p)
            elif flags & ANIM_ANIMROT:
                offs = struct.unpack_from('<3h', d, p)
                ang = np.array([anim_value(d, p + of, frame) * s if of else 0.0
                                for of, s in zip(offs, b['rotscale'])])
                quat[bone] = euler_quat(ang if bdelta else ang + b['rot'])
            elif bdelta:
                quat[bone] = (0.0, 0.0, 0.0, 1.0)
            else:
                quat[bone] = b['quat']
            if flags & ANIM_RAWPOS:
                pos[bone] = vec48(d, p + (6 if flags & ANIM_RAWROT else 0) + (8 if flags & ANIM_RAWROT2 else 0))
            elif flags & ANIM_ANIMPOS:
                q = p + (6 if flags & ANIM_ANIMROT else 0)
                offs = struct.unpack_from('<3h', d, q)
                v = np.array([anim_value(d, q + of, frame) * s if of else 0.0
                              for of, s in zip(offs, b['posscale'])])
                pos[bone] = v if bdelta else v + b['pos']
            elif bdelta:
                pos[bone] = 0.0
            else:
                pos[bone] = b['pos']
            if not nxt:
                break
            o += nxt

    def _frame_anim(self, d, base, frame, pos, quat, got):
        """CS:GO mstudio_frame_anim_t: constantsoffset, frameoffset, framelength, unused[3], flags[numbones]."""
        const_off, frame_off, frame_len = _i(d, base, 3)
        n = len(self.bones)
        flags = d[base + 24:base + 24 + n]
        c, f = base + const_off, base + frame_off + frame * frame_len
        start = f
        for k, fl in enumerate(flags):
            got[k] = fl != 0
            if fl & 0x40:
                quat[k], c = quat48s(d, c), c + 6
            if fl & 0x02:
                quat[k], c = quat48(d, c), c + 6
            if fl & 0x01:
                pos[k], c = vec48(d, c), c + 6
            if fl & 0x80:
                quat[k], f = quat48s(d, f), f + 6
            if fl & 0x08:
                quat[k], f = quat48(d, f), f + 6
            if fl & 0x04:
                pos[k], f = vec48(d, f), f + 6
            if fl & 0x10:
                pos[k], f = np.frombuffer(d, '<f4', 3, f).astype('f8'), f + 12
        if frame_off and f - start != frame_len:
            raise ValueError('frame animation layout does not add up (%d != %d)' % (f - start, frame_len))

    def anim_pose(self, k, frame):
        """Animation k at a fractional frame: per-frame quaternions blended (QuaternionBlend) and positions
        lerped, as CalcBoneQuaternion / CalcBonePosition do."""
        a = self.anims[k]
        f0 = int(np.floor(frame))
        s = frame - f0
        p0, q0, got = self.anim_frame(k, f0)
        if s < 1e-6 or f0 + 1 >= a['frames']:
            return p0, q0, got
        p1, q1, _ = self.anim_frame(k, f0 + 1)
        return p0 * (1 - s) + p1 * s, np.array([qblend(a_, b_, s) for a_, b_ in zip(q0, q1)]), got

    # sequences -------------------------------------------------------------
    def _seqdesc(self, o, k):
        d = self.d
        s = Sequence()
        s.model, s.local_index = self, k
        s.label = _s(d, o + _i(d, o + 4))
        s.activity = _s(d, o + _i(d, o + 8)) if _i(d, o + 8) else ''
        s.flags = _i(d, o + 12)
        s.actweight = _i(d, o + 20)
        nev, evoff = _i(d, o + 24, 2)
        s.events = []
        for e in range(nev):
            eo = o + evoff + e * 80
            cycle, num, typ = _f(d, eo), _i(d, eo + 4), _i(d, eo + 8)
            options = d[eo + 12:eo + 76].split(b'\0')[0].decode('utf-8', 'replace')
            nameoff = _i(d, eo + 76)
            name = _s(d, eo + nameoff) if (nameoff and typ & AE_TYPE_NEWEVENTSYSTEM) else OLD_EVENTS.get(num, str(num))
            s.events.append(Event(cycle, num, typ, options, name))
        s.bbmin, s.bbmax = _f(d, o + 32, 3), _f(d, o + 44, 3)
        nblends, aoff = _i(d, o + 56), _i(d, o + 60)
        g0, g1 = _i(d, o + 68, 2)
        s.grid = (g0, g1)
        s.anims = np.array(struct.unpack_from('<%dh' % (g0 * g1), d, o + aoff)).reshape(g1, g0)
        s.paramindex = _i(d, o + 76, 2)
        s.paramstart, s.paramend = _f(d, o + 84, 2), _f(d, o + 92, 2)
        s.params = [self.poseparams[p]['name'] if 0 <= p < len(self.poseparams) else None for p in s.paramindex]
        s.fadein, s.fadeout = _f(d, o + 104), _f(d, o + 108)
        s.nextseq = _i(d, o + 136)
        nal, aloff = _i(d, o + 148), _i(d, o + 152)
        s.autolayers = []
        for a in range(nal):
            ao = o + aloff + a * 24
            seq, posep = struct.unpack_from('<hh', d, ao)
            s.autolayers.append({'sequence': seq, 'pose': posep, 'flags': _i(d, ao + 4),
                                 'start': _f(d, ao + 8), 'peak': _f(d, ao + 12), 'tail': _f(d, ao + 16),
                                 'end': _f(d, ao + 20)})
        s.weights = np.array(_f(d, o + _i(d, o + 156), len(self.bones)) if self.bones else [], 'f8').reshape(-1)
        nmod, modoff = _i(d, o + 188), _i(d, o + 184)
        s.activity_modifiers = [_s(d, o + modoff + m * 4 + _i(d, o + modoff + m * 4)) for m in range(nmod)] \
            if self.version >= 49 and 0 < nmod < 64 else []
        first = self.anims[s.anims.flat[0]]
        s.fps, s.frames = first['fps'], first['frames']
        s.looping = bool(s.flags & STUDIO_LOOPING)
        s.delta = bool(first['flags'] & STUDIO_DELTA)
        s.duration = (s.frames - 1) / s.fps if s.frames > 1 and s.fps > 0 else 0.0
        return s


def _find(root, name):
    name = name.replace('\\', '/')
    for cand in (os.path.join(root, name), os.path.join(root, 'models', name)):
        if os.path.exists(cand):
            return cand
    raise FileNotFoundError('%s (from %s)' % (name, root))


def game_root(path):
    """The folder holding models/ for a file at .../models/..."""
    p = os.path.abspath(path).replace('\\', '/')
    k = p.lower().rfind('/models/')
    return p[:k] if k >= 0 else os.path.dirname(p)


class Model:
    """A model with its $includemodels (CStudioHdr's virtual model)."""

    def __init__(self, path, root=None):
        self.main = File(path)
        root = root or game_root(path)
        self.files = [self.main]
        seen = {os.path.abspath(path).lower()}
        k = 0
        while k < len(self.files):                     # includes of includes, breadth first like Source
            for inc in self.files[k].includes:
                p = _find(root, inc)
                if os.path.abspath(p).lower() not in seen:
                    seen.add(os.path.abspath(p).lower())
                    self.files.append(File(p))
            k += 1
        self.bones = self.main.bones
        self.names = [b['name'] for b in self.bones]
        self.parents = [b['parent'] for b in self.bones]
        self.sequences = []
        byname = {}
        for f in self.files:
            for s in f.sequences:
                key = s.label.lower()
                if key not in byname:
                    byname[key] = len(self.sequences)
                    self.sequences.append(s)
                elif self.sequences[byname[key]].flags & STUDIO_OVERRIDE:
                    self.sequences[byname[key]] = s
        self._byname = byname
        # bone maps: file bone index -> main bone index (by name)
        self._maps = {id(f): np.array([self.main.bone_index.get(b['name'].lower(), -1) for b in f.bones])
                      for f in self.files}
        params = {}
        for f in self.files:
            for p in f.poseparams:
                params.setdefault(p['name'].lower(), p)
        self.poseparams = params

    def sequence(self, label):
        k = self._byname.get(label.lower())
        return None if k is None else self.sequences[k]

    def by_activity(self, activity):
        return [s for s in self.sequences if s.activity.lower() == activity.lower()]

    def activities(self):
        out = {}
        for s in self.sequences:
            if s.activity:
                out.setdefault(s.activity, []).append(s)
        return out

    def bind(self):
        return (np.array([b['pos'] for b in self.bones]), np.array([b['quat'] for b in self.bones]))

    def _grid(self, seq, params):
        """[(anim index, weight)] of a sequence's blend grid for the given pose parameter values."""
        g0, g1 = seq.grid
        if g0 * g1 == 1:
            return [(int(seq.anims[0, 0]), 1.0)]
        cells = []
        for axis, size in ((0, g0), (1, g1)):
            if size <= 1:
                cells.append((0, 0, 0.0))
                continue
            name = seq.params[axis]
            pp = self.poseparams.get(name.lower()) if name else None
            value = (params or {}).get(name, 0.0) if name else 0.0
            lo, hi = seq.paramstart[axis], seq.paramend[axis]
            if pp is not None and pp['loop'] and hi > lo:
                span = pp['loop']
                while value < lo:
                    value += span
                while value > hi:
                    value -= span
            t = 0.0 if hi == lo else min(max((value - lo) / (hi - lo), 0.0), 1.0)
            x = t * (size - 1)
            i0 = min(int(x), size - 2)
            cells.append((i0, i0 + 1, x - i0))
        (a0, a1, s0), (b0, b1, s1) = cells
        out = [((a0, b0), (1 - s0) * (1 - s1)), ((a1, b0), s0 * (1 - s1)),
               ((a0, b1), (1 - s0) * s1), ((a1, b1), s0 * s1)]
        return [(int(seq.anims[j, i]), w) for (i, j), w in out if w > 1e-6]

    def pose(self, seq, frame, params=None):
        """Local bone transforms of the main file at a (fractional) frame of a sequence."""
        if isinstance(seq, str):
            seq = self.sequence(seq)
        f = seq.model
        mp = self._maps[id(f)]
        pos, quat = self.bind()
        if seq.delta:
            pos[:] = 0.0
            quat[:] = (0.0, 0.0, 0.0, 1.0)
        acc_p, acc_q, total, got = None, None, 0.0, None
        for k, w in self._grid(seq, params):
            p, q, g = f.anim_pose(k, min(frame, f.anims[k]['frames'] - 1))
            if acc_p is None:
                acc_p, acc_q, total, got = p * w, q.copy(), w, g
            else:
                total += w
                acc_p += p * w
                acc_q = np.array([qslerp(a, b, w / total) for a, b in zip(acc_q, q)])
                got = got | g
        acc_p /= total
        for j, m in enumerate(mp):
            if m >= 0:
                pos[m], quat[m] = acc_p[j], acc_q[j]
        return pos, quat

    def pose_at_cycle(self, seq, cycle, params=None):
        if isinstance(seq, str):
            seq = self.sequence(seq)
        return self.pose(seq, cycle * max(seq.frames - 1, 0), params)

    # world transforms with procedural bones --------------------------------
    def world(self, pos, quat):
        """Model-space 4x4 bone matrices (BuildBoneChain + procedural bones of the main file)."""
        n = len(self.bones)
        out = np.zeros((n, 4, 4))
        for i, b in enumerate(self.bones):
            local = matrix(pos[i], quat[i])
            par = b['parent']
            out[i] = local if par < 0 else out[par] @ local
            if b['proc'] is not None:
                m = self._procedural(i, b, out, pos, quat)
                if m is not None:
                    out[i] = m
        return out

    def _procedural(self, i, b, out, pos, quat):
        proc, kind, par = b['proc'], b['proctype'], b['parent']
        pm = out[par] if par >= 0 else np.eye(4)
        if kind == PROC_QUATINTERP:
            # DoQuatInterpBone: weight triggers by how close the control bone's local rotation is
            src = quat[proc['control']]
            weights, total = [], 0.0
            for t in proc['triggers']:
                dot = abs(float(t['trigger'] @ src))
                dot = min(max(dot, -1.0), 1.0)
                w = 1 - t['inv_tolerance'] * np.arccos(dot) * 2      # 2 * acos = angle between rotations
                w = max(0.0, w)
                weights.append(w)
                total += w
            if total <= 0:
                return None
            weights = [w / total for w in weights]
            q, p = np.zeros(4), np.zeros(3)
            first = None
            for w, t in zip(weights, proc['triggers']):
                if w <= 0:
                    continue
                tq = t['quat'] if first is None else qalign(first, t['quat'])
                first = tq if first is None else first
                q += tq * w
                p += t['pos'] * w
            q /= np.linalg.norm(q)
            return pm @ matrix(p, q)
        if kind == PROC_AIMATBONE:
            aim_par, aim = proc['parent'], proc['aim']
            if aim < 0 or aim_par < 0:
                return None
            start = (out[aim_par] @ np.append(proc['basepos'], 1))[:3]
            target = out[aim][:3, 3]
            fwd = target - start
            if np.linalg.norm(fwd) < 1e-6:
                return None
            fwd /= np.linalg.norm(fwd)
            up = out[aim_par][:3, :3] @ proc['upvector']
            # build a rotation that turns aimvector to fwd with upvector closest to up (DoAimAtBone)
            right = np.cross(fwd, up)
            right /= max(np.linalg.norm(right), 1e-9)
            up = np.cross(right, fwd)
            world_aim = np.column_stack([fwd, up, right])
            av = proc['aimvector'] / np.linalg.norm(proc['aimvector'])
            uv = proc['upvector'] / np.linalg.norm(proc['upvector'])
            rv = np.cross(av, uv)
            rv /= max(np.linalg.norm(rv), 1e-9)
            uv = np.cross(rv, av)
            local_aim = np.column_stack([av, uv, rv])
            m = np.eye(4)
            m[:3, :3] = world_aim @ local_aim.T
            m[:3, 3] = start
            return m
        if kind in (PROC_TWIST_MASTER, PROC_TWIST_SLAVE):
            return None            # applied to the targets in _twist (world() calls it after the chain)
        return None


def load(path, root=None):
    return Model(str(path), root)


def pick_weighted(seqs, rng=np.random):
    """SelectWeightedSequence: a random sequence among those of one activity, by actweight."""
    seqs = [s for s in seqs if s.actweight > 0] or list(seqs)
    if not seqs:
        return None
    w = np.array([max(s.actweight, 1) for s in seqs], 'f8')
    return seqs[int(rng.choice(len(seqs), p=w / w.sum()))]


if __name__ == '__main__':
    import sys
    m = load(sys.argv[1])
    print('files:', [f.path for f in m.files])
    print('bones (%d):' % len(m.bones))
    for i, b in enumerate(m.bones):
        print('  %3d %-40s parent %3d proc %d flags %#x' % (i, b['name'], b['parent'], b['proctype'], b['flags']))
    print('pose params:', [(p['name'], p['start'], p['end']) for p in m.poseparams.values()])
    for s in m.sequences:
        anims = [s.model.anims[k] for k in s.anims.flat]
        print('%-32s %-30s w%-2d frames %4d fps %5.1f dur %.3f flags %#x fade %.2f/%.2f grid %s anims %s %s' % (
            s.label, s.activity, s.actweight, s.frames, s.fps, s.duration, s.flags, s.fadein, s.fadeout,
            s.grid, [(a['name'], hex(a['flags']), a['block'], a['sectionframes']) for a in anims][:2],
            os.path.basename(s.model.path)))
        for e in s.events:
            print('      event', e)
        for a in s.autolayers:
            print('      layer', a)
