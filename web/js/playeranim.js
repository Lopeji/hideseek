// Third-person player animation as CS:GO's models are built for it, without three.js (players.js draws it).
//
//   const set = new AnimSet(json, arrayBuffer);          // web/models/players/animset_ct.json + .bin
//   const rig = new Rig(set, modelBones);                // [{name, parent, pos [3], quat [4]}] of the agent model
//   const state = new PlayerAnimState(set);
//   state.update(dt, { o, yaw, pitch, duck, ground, item });   // game units, the game's yaw / pitch in degrees
//   state.event('fire', { alt });                        // also 'deploy', 'hurt'
//   const pose = state.evaluate(rig);                    // {p, q}: local Source transforms of every model bone
//
// Two parts:
//
// 1. Source bone setup (bone_setup.cpp of the public 2013 Source SDK), applied to the data in the model:
//    CalcPoseSingle (blend grids by pose parameter, with pose keys and the three-way triangle blend), CalcAnimation
//    (frames interpolated), SlerpBones (sequence weight lists; delta sequences added, STUDIO_POST on the right),
//    AccumulatePose and AddSequenceLayers (autolayers). One addition is inferred, not from the SDK: CS:GO's
//    animset drives its autolayers by pose parameter with start = peak = end = 0 and tail = 1, which in the 2013
//    code would mean "always full weight"; here such a layer weighs the pose parameter's value (0..1), the only
//    reading under which the model's move_blend_* / aim_blend_* parameters do anything.
//
// 2. PlayerAnimState: which sequences play, with which weights and pose parameters. CS:GO's own code for this
//    is not public, so this part is a reconstruction from what the model holds (sequence names, activities,
//    activity modifiers, weight lists, pose parameters and their ranges, movement distances) and how CS:GO is
//    seen to play; values marked "estimate" are not from a game file. Layer order follows the weight lists:
//    the aim matrix is a full-body pose, so it goes first; movement has zero weight on the arms, so it comes after
//    the aim and weapon layers and leaves them the arms.
import { itemById } from './house.js';

const STUDIO_LOOPING = 0x1, STUDIO_DELTA = 0x4, STUDIO_POST = 0x10, STUDIO_CYCLEPOSE = 0x80, STUDIO_REALTIME = 0x100;
const AL_SPLINE = 0x40, AL_XFADE = 0x80, AL_NOBLEND = 0x200, AL_LOCAL = 0x1000, AL_POSE = 0x4000;
const Q16 = 1 / 32767;

// ---------------------------------------------------------------- data

export class AnimSet {
  constructor(head, buffer) {
    this.bones = head.bones;
    this.poseparams = head.poseparams;
    this.sequences = head.sequences;
    this.anims = head.anims;
    const [ro, rn] = head.bin.rotations, [po, pn] = head.bin.positions;
    this.rot = new Int16Array(buffer, ro, rn);
    this.pos = new Float32Array(buffer, po, pn);
    this.paramIndex = new Map(this.poseparams.map((p, i) => [p.name.toLowerCase(), i]));
    this.seqIndex = new Map(this.sequences.map((s, i) => [s.label.toLowerCase(), i]));
    for (const s of this.sequences) {
      s.paramIdx = s.params.map(n => (n ? this.paramIndex.get(n.toLowerCase()) ?? -1 : -1));
      s.cycleIdx = s.cyclepose ? this.paramIndex.get(s.cyclepose.toLowerCase()) ?? -1 : -1;
      const first = this.anims[s.anims[0][0]];
      s.delta = first.delta;
      s.allzeros = s.anims.flat().every(k => this.anims[k].allzeros);
      s.duration = first.frames > 1 && first.fps > 0 ? (first.frames - 1) / first.fps : 0;
      s.looping = !!(s.flags & STUDIO_LOOPING);
      for (const al of s.autolayers) al.poseIdx = al.pose ? this.paramIndex.get(al.pose.toLowerCase()) ?? -1 : -1;
    }
  }

  seq(label) { return this.seqIndex.get(label.toLowerCase()) ?? -1; }

  // pose parameter value (in its own units) -> Source's stored 0..1 setting
  setParam(params, name, value) {
    const i = this.paramIndex.get(name.toLowerCase());
    if (i === undefined) return;
    const p = this.poseparams[i];
    if (p.loop) {
      const wrap = (p.start + p.end) / 2 + p.loop / 2;
      const shift = p.loop - wrap;
      value -= p.loop * Math.floor((value + shift) / p.loop);
    }
    params[i] = p.end === p.start ? 0 : Math.min(1, Math.max(0, (value - p.start) / (p.end - p.start)));
  }

  // the sequences of an activity that fit a set of modifiers best (more matches first, fewer extras next)
  select(activity, modifiers, random = Math.random) {
    let best = [], score = -Infinity;
    activity = activity.toUpperCase();
    this.sequences.forEach((s, i) => {
      if (s.activity.toUpperCase() !== activity) return;
      const hit = s.modifiers.filter(m => modifiers.includes(m)).length;
      const v = hit * 2 - (s.modifiers.length - hit);
      if (v > score) { score = v; best = [i]; } else if (v === score) best.push(i);
    });
    if (!best.length) return -1;
    const total = best.reduce((t, i) => t + Math.max(1, this.sequences[i].actweight), 0);
    let r = random() * total;
    for (const i of best) if ((r -= Math.max(1, this.sequences[i].actweight)) <= 0) return i;
    return best[best.length - 1];
  }

  // does any sequence of the activity name this modifier?
  hasModifier(activity, modifier) {
    activity = activity.toUpperCase();
    return this.sequences.some(s => s.activity.toUpperCase() === activity && s.modifiers.includes(modifier));
  }
}

// The animset's bones reach the agent model's bones by name (Source's virtual model).
export class Rig {
  constructor(set, modelBones) {
    const n = this.n = modelBones.length;
    this.set = set;
    this.parent = Int16Array.from(modelBones, b => b.parent);
    this.bindPos = new Float32Array(3 * n);
    this.bindQuat = new Float32Array(4 * n);
    modelBones.forEach((b, i) => { this.bindPos.set(b.pos, 3 * i); this.bindQuat.set(b.quat, 4 * i); });
    const byName = new Map(modelBones.map((b, i) => [b.name.toLowerCase(), i]));
    this.map = Int16Array.from(set.bones, b => byName.get(b.name.toLowerCase()) ?? -1);
    this.mapped = new Uint8Array(n);
    for (const m of this.map) if (m >= 0) this.mapped[m] = 1;
    // weight lists on model bones: the first animset bone of a name decides, as Source's boneMap does
    const first = new Int16Array(n).fill(-1);
    this.map.forEach((m, j) => { if (m >= 0 && first[m] < 0) first[m] = j; });
    this.weights = set.sequences.map(s => Float32Array.from(first, j => (j >= 0 ? s.weights[j] : 0)));
    // tracks with model bone numbers: [bone, rot offset, rot per frame, pos offset, pos per frame] * count
    this.tracks = set.anims.map(a => {
      const t = new Int32Array(a.tracks.length * 5);
      a.tracks.forEach((tr, k) => { t.set(tr, 5 * k); t[5 * k] = this.map[tr[0]]; });
      return t;
    });
    this.pool = [];
    this.depth = 0;
  }

  pose() { return { p: new Float32Array(3 * this.n), q: new Float32Array(4 * this.n) }; }

  bind(out = this.pose()) {
    out.p.set(this.bindPos);
    out.q.set(this.bindQuat);
    return out;
  }

  temp() {
    if (this.depth >= this.pool.length) this.pool.push(this.pose());
    return this.pool[this.depth++];
  }

  free(k = 1) { this.depth -= k; }
}

// ---------------------------------------------------------------- quaternions (x y z w in flat arrays)

function normalize(q, i) {
  const l = Math.hypot(q[i], q[i + 1], q[i + 2], q[i + 3]) || 1;
  q[i] /= l; q[i + 1] /= l; q[i + 2] /= l; q[i + 3] /= l;
}

// QuaternionSlerp(p, q, t): p and q aligned first
function slerp(out, o, p, pi, q, qi, t) {
  let qx = q[qi], qy = q[qi + 1], qz = q[qi + 2], qw = q[qi + 3];
  const px = p[pi], py = p[pi + 1], pz = p[pi + 2], pw = p[pi + 3];
  let cos = px * qx + py * qy + pz * qz + pw * qw;
  if (cos < 0) { qx = -qx; qy = -qy; qz = -qz; qw = -qw; cos = -cos; }
  let s0, s1;
  if (cos > 0.9995) { s0 = 1 - t; s1 = t; } else {
    const om = Math.acos(cos), sin = Math.sin(om);
    s0 = Math.sin((1 - t) * om) / sin; s1 = Math.sin(t * om) / sin;
  }
  out[o] = px * s0 + qx * s1; out[o + 1] = py * s0 + qy * s1;
  out[o + 2] = pz * s0 + qz * s1; out[o + 3] = pw * s0 + qw * s1;
  normalize(out, o);
}

// QuaternionBlend: aligned linear blend, normalised
function nblend(out, o, p, pi, q, qi, t) {
  const sign = p[pi] * q[qi] + p[pi + 1] * q[qi + 1] + p[pi + 2] * q[qi + 2] + p[pi + 3] * q[qi + 3] < 0 ? -1 : 1;
  const a = 1 - t, b = t * sign;
  out[o] = p[pi] * a + q[qi] * b; out[o + 1] = p[pi + 1] * a + q[qi + 1] * b;
  out[o + 2] = p[pi + 2] * a + q[qi + 2] * b; out[o + 3] = p[pi + 3] * a + q[qi + 3] * b;
  normalize(out, o);
}

const sc = new Float32Array(4);
// QuaternionScale: the rotation q scaled by t about its own axis
function qscale(q, i, t) {
  let sinom = Math.min(Math.hypot(q[i], q[i + 1], q[i + 2]), 1);
  const sinsom = Math.sin(Math.asin(sinom) * t);
  const k = sinsom / (sinom + 1.1920929e-7);
  sc[0] = q[i] * k; sc[1] = q[i + 1] * k; sc[2] = q[i + 2] * k;
  const r = Math.sqrt(Math.max(0, 1 - sinsom * sinsom));
  sc[3] = q[i + 3] < 0 ? -r : r;
  return sc;
}

function mul(out, o, a, ai, b, bi) {
  const ax = a[ai], ay = a[ai + 1], az = a[ai + 2], aw = a[ai + 3];
  const bx = b[bi], by = b[bi + 1], bz = b[bi + 2], bw = b[bi + 3];
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

// ---------------------------------------------------------------- Source bone setup

const qa = new Float32Array(4), qb = new Float32Array(4);

// CalcAnimation: one animation at a cycle, on the model bones the animset reaches
export function calcAnimation(rig, k, cycle, out) {
  const set = rig.set, a = set.anims[k], n = rig.n, { p, q } = out;
  for (let i = 0; i < n; i++) {
    if (!rig.mapped[i]) continue;
    if (a.delta) {
      p[3 * i] = p[3 * i + 1] = p[3 * i + 2] = 0;
      q[4 * i] = q[4 * i + 1] = q[4 * i + 2] = 0; q[4 * i + 3] = 1;
    } else {
      p[3 * i] = rig.bindPos[3 * i]; p[3 * i + 1] = rig.bindPos[3 * i + 1]; p[3 * i + 2] = rig.bindPos[3 * i + 2];
      q[4 * i] = rig.bindQuat[4 * i]; q[4 * i + 1] = rig.bindQuat[4 * i + 1];
      q[4 * i + 2] = rig.bindQuat[4 * i + 2]; q[4 * i + 3] = rig.bindQuat[4 * i + 3];
    }
  }
  const tr = rig.tracks[k];
  if (!tr.length) return;
  const frames = a.frames, f = Math.min(Math.max(cycle, 0), 1) * (frames - 1);
  const f0 = Math.min(Math.floor(f), frames - 1), f1 = Math.min(f0 + 1, frames - 1), s = f - f0;
  const R = set.rot, P = set.pos;
  for (let t = 0; t < tr.length; t += 5) {
    const b = tr[t];
    if (b < 0) continue;
    let r = tr[t + 1];
    if (tr[t + 2] && s > 0 && f1 !== f0) {
      const r0 = r + 4 * f0, r1 = r + 4 * f1;
      for (let c = 0; c < 4; c++) { qa[c] = R[r0 + c] * Q16; qb[c] = R[r1 + c] * Q16; }
      nblend(q, 4 * b, qa, 0, qb, 0, s);
    } else {
      if (tr[t + 2]) r += 4 * f0;
      q[4 * b] = R[r] * Q16; q[4 * b + 1] = R[r + 1] * Q16; q[4 * b + 2] = R[r + 2] * Q16; q[4 * b + 3] = R[r + 3] * Q16;
      normalize(q, 4 * b);
    }
    let v = tr[t + 3];
    if (tr[t + 4]) {
      const v0 = v + 3 * f0, v1 = v + 3 * f1;
      for (let c = 0; c < 3; c++) p[3 * b + c] = P[v0 + c] * (1 - s) + P[v1 + c] * s;
    } else {
      p[3 * b] = P[v]; p[3 * b + 1] = P[v + 1]; p[3 * b + 2] = P[v + 2];
    }
  }
}

// Studio_LocalPoseParameter -> [setting 0..1 within the cell, cell index]
export function localPoseParameter(set, seq, axis, params) {
  const ip = seq.paramIdx[axis];
  if (ip < 0) return [0, 0];
  const pose = set.poseparams[ip], size = seq.grid[axis];
  let value = params[ip], setting, index = 0;
  if (!seq.posekeys) {
    const lo = (seq.paramstart[axis] - pose.start) / (pose.end - pose.start);
    const hi = (seq.paramend[axis] - pose.start) / (pose.end - pose.start);
    setting = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
    if (size > 2) {
      index = Math.min(Math.floor(setting * (size - 1)), size - 2);
      setting = setting * (size - 1) - index;
    }
    return [setting, index];
  }
  const keys = seq.posekeys[axis];
  value = value * (pose.end - pose.start) + pose.start;
  for (;;) {
    setting = (value - keys[index]) / (keys[index + 1] - keys[index]);
    if (index < size - 2 && setting > 1) { index++; continue; }
    break;
  }
  return [Math.min(1, Math.max(0, setting)), index];
}

function blendBones(rig, w, a, b, s, delta) {
  if (s <= 0) return;
  const n = rig.n;
  for (let i = 0; i < n; i++) {
    if (w[i] <= 0) continue;
    if (s >= 1) {
      a.q[4 * i] = b.q[4 * i]; a.q[4 * i + 1] = b.q[4 * i + 1]; a.q[4 * i + 2] = b.q[4 * i + 2]; a.q[4 * i + 3] = b.q[4 * i + 3];
      a.p[3 * i] = b.p[3 * i]; a.p[3 * i + 1] = b.p[3 * i + 1]; a.p[3 * i + 2] = b.p[3 * i + 2];
      continue;
    }
    (delta ? nblend : slerp)(a.q, 4 * i, a.q, 4 * i, b.q, 4 * i, s);
    for (let c = 0; c < 3; c++) a.p[3 * i + c] = a.p[3 * i + c] * (1 - s) + b.p[3 * i + c] * s;
  }
}

// CalcPoseSingle: false when the sequence's animations hold nothing (all zeros)
export function calcPoseSingle(rig, si, cycle, params, out) {
  const set = rig.set, seq = set.sequences[si];
  if (seq.allzeros) return false;
  const [s0, i0] = localPoseParameter(set, seq, 0, params);
  const [s1, i1] = localPoseParameter(set, seq, 1, params);
  if (seq.flags & STUDIO_CYCLEPOSE) cycle = seq.cycleIdx >= 0 ? params[seq.cycleIdx] : 0;
  else if (cycle < 0 || cycle >= 1) {
    if (seq.looping) { cycle -= Math.floor(cycle); } else cycle = Math.min(1, Math.max(0, cycle));
  }
  const A = (x, y) => seq.anims[i1 + y]?.[i0 + x] ?? seq.anims[i1][i0];
  const w = rig.weights[si], delta = seq.delta;
  const lo = v => v < 0.001, hi = v => v > 0.999;
  if ((lo(s0) || hi(s0)) && (lo(s1) || hi(s1))) {
    calcAnimation(rig, A(hi(s0) ? 1 : 0, hi(s1) ? 1 : 0), cycle, out);
  } else if (lo(s0) || hi(s0)) {
    const x = hi(s0) ? 1 : 0, b = rig.temp();
    calcAnimation(rig, A(x, 0), cycle, out);
    calcAnimation(rig, A(x, 1), cycle, b);
    blendBones(rig, w, out, b, s1, delta);
    rig.free();
  } else if (lo(s1) || hi(s1)) {
    const y = hi(s1) ? 1 : 0, b = rig.temp();
    calcAnimation(rig, A(0, y), cycle, out);
    calcAnimation(rig, A(1, y), cycle, b);
    blendBones(rig, w, out, b, s0, delta);
    rig.free();
  } else {
    // Calc3WayBlendIndices: the triangle of the cell the setting is in
    const even = ((i0 + i1) & 1) === 0;
    let c, w0, w1;
    if (even) {
      if (s0 > s1) { c = [[0, 0], [1, 0], [1, 1]]; w0 = 1 - s0; w1 = s0 - s1; } else { c = [[1, 1], [0, 1], [0, 0]]; w0 = s0; w1 = s1 - s0; }
    } else if (s0 + s1 > 1) { c = [[1, 0], [1, 1], [0, 1]]; w0 = 1 - s1; w1 = s0 - 1 + s1; } else { c = [[0, 1], [0, 0], [1, 0]]; w0 = s1; w1 = 1 - s0 - s1; }
    const w2 = 1 - w0 - w1, b = rig.temp(), d = rig.temp();
    calcAnimation(rig, A(...c[0]), cycle, out);
    calcAnimation(rig, A(...c[1]), cycle, b);
    calcAnimation(rig, A(...c[2]), cycle, d);
    blendBones(rig, w, out, b, w0 + w1 > 0 ? w1 / (w0 + w1) : 0, delta);
    blendBones(rig, w, out, d, w2, delta);
    rig.free(2);
  }
  return true;
}

// SlerpBones: a sequence's pose onto the pose so far, by weight times the sequence's weight list
export function slerpBones(rig, si, pose, src, s) {
  if (s <= 0) return;
  s = Math.min(s, 1);
  const seq = rig.set.sequences[si], w = rig.weights[si], n = rig.n;
  const post = seq.flags & STUDIO_POST;
  for (let i = 0; i < n; i++) {
    const s2 = s * w[i];
    if (s2 <= 0) continue;
    if (seq.delta) {
      const d = qscale(src.q, 4 * i, s2);
      if (post) mul(pose.q, 4 * i, pose.q, 4 * i, d, 0);
      else mul(pose.q, 4 * i, d, 0, pose.q, 4 * i);
      normalize(pose.q, 4 * i);
      for (let c = 0; c < 3; c++) pose.p[3 * i + c] += src.p[3 * i + c] * s2;
    } else {
      slerp(pose.q, 4 * i, pose.q, 4 * i, src.q, 4 * i, s2);
      for (let c = 0; c < 3; c++) pose.p[3 * i + c] = pose.p[3 * i + c] * (1 - s2) + src.p[3 * i + c] * s2;
    }
  }
}

const spline = s => s * s * (3 - 2 * s);

// AddSequenceLayers (the autolayers of a sequence)
function addSequenceLayers(rig, si, pose, cycle, params, weight) {
  const set = rig.set, seq = set.sequences[si];
  for (const al of seq.autolayers) {
    if (al.flags & AL_LOCAL) continue;
    let layerCycle = cycle, layerWeight = weight;
    const usePose = al.flags & AL_POSE;
    if (usePose && al.start === al.end) {
      // CS:GO's pose-driven layer (see the top of the file): weighs its pose parameter, an inference
      let s = al.poseIdx >= 0 ? params[al.poseIdx] : 0;
      if (al.flags & AL_SPLINE) s = spline(s);
      layerWeight = weight * s;
    } else if (al.start !== al.end) {
      let index;
      if (!usePose) index = cycle;
      else if (al.poseIdx >= 0) {
        const p = set.poseparams[al.poseIdx];
        index = params[al.poseIdx] * (p.end - p.start) + p.start;
      } else index = 0;
      if (index < al.start || index >= al.end) continue;
      let s = 1;
      if (index < al.peak && al.start !== al.peak) s = (index - al.start) / (al.peak - al.start);
      else if (index > al.tail && al.end !== al.tail) s = (al.end - index) / (al.end - al.tail);
      if (al.flags & AL_SPLINE) s = spline(s);
      if (al.flags & AL_XFADE && index > al.tail) layerWeight = (s * weight) / (1 - weight + s * weight);
      else if (al.flags & AL_NOBLEND) layerWeight = s;
      else layerWeight = weight * s;
      if (!usePose) layerCycle = (cycle - al.start) / (al.end - al.start);
    }
    accumulatePose(rig, pose, al.sequence, layerCycle, params, layerWeight);
  }
}

// AccumulatePose: a sequence (and its autolayers) onto the pose at a weight
export function accumulatePose(rig, pose, si, cycle, params, weight) {
  weight = Math.min(1, Math.max(0, weight));
  if (si < 0 || weight <= 0) return;
  const tmp = rig.temp();
  if (calcPoseSingle(rig, si, cycle, params, tmp)) slerpBones(rig, si, pose, tmp, weight);
  rig.free();
  addSequenceLayers(rig, si, pose, cycle, params, weight);
}

// ground distance one cycle of a (moving) sequence covers at these pose parameters, with its autolayers' weights
export function cycleDistance(set, si, params) {
  const seq = set.sequences[si];
  let total = 0, weight = 0;
  const [s0, i0] = localPoseParameter(set, seq, 0, params);
  const row = seq.anims[0];
  if (row.length > 1) {
    const a = set.anims[row[i0]].distance, b = set.anims[row[Math.min(i0 + 1, row.length - 1)]].distance;
    if (a || b) { total += a * (1 - s0) + b * s0; weight += 1; }
  } else if (set.anims[row[0]].distance) { total += set.anims[row[0]].distance; weight += 1; }
  let mixed = weight ? total : 0;
  for (const al of seq.autolayers) {
    if (!(al.flags & AL_POSE) || al.poseIdx < 0) continue;
    const s = params[al.poseIdx];
    const d = cycleDistance(set, al.sequence, params);
    if (s > 0 && d > 0) mixed = mixed ? mixed * (1 - s) + d * s : d;
  }
  return mixed;
}

// ---------------------------------------------------------------- the player's animation state

const angle = a => ((a % 360) + 540) % 360 - 180;                  // -180..180
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const approach = (target, value, step) => (value < target ? Math.min(target, value + step) : Math.max(target, value - step));
const approachAngle = (target, value, step) => {
  const d = angle(target - value);
  return angle(value + clamp(d, -step, step));
};

// items_game.txt "player_animation_extension" of each item, as the animset's activity modifier
// (the file says "gren" for the Bump Mine; the animset's sequences call the group "grenade")
export const ITEM_GROUP = { knife: 'knife', taser: 'pistol', healthshot: 'c4', bumpmine: 'grenade' };
const WALK_FRACTION = 0.52, DUCK_FRACTION = 0.34;   // CS:GO walk and duck speed modifiers (cs-movement settings)
const MAX_BODY_YAW = 60;          // the body_yaw pose parameter's range in the animset
const DUCK_RATE = 1 / 0.2;        // estimate: duck amount per second when the network gives only ducked / not
const LAND_HEAVY_SPEED = 580;     // estimate: falling faster than this lands heavy (fall damage starts near 580)

class Layer {
  constructor() { this.seq = -1; this.cycle = 0; this.weight = 0; this.rate = 0; this.age = 0; }
  start(set, si, rate = 1) {
    this.seq = si; this.cycle = 0; this.age = 0;
    const s = set.sequences[si];
    this.rate = s && s.duration > 0 ? rate / s.duration : 0;
  }
  stop() { this.seq = -1; this.weight = 0; }
  // play once with the sequence's own fade in / out
  advanceOnce(set, dt) {
    if (this.seq < 0) return;
    const s = set.sequences[this.seq];
    this.age += dt;
    this.cycle += dt * this.rate;
    if (this.cycle >= 1) { this.stop(); return; }
    const left = (1 - this.cycle) * s.duration;
    this.weight = Math.min(s.fadein > 0 ? this.age / s.fadein : 1, s.fadeout > 0 ? left / s.fadeout : 1, 1);
  }
}

export class PlayerAnimState {
  constructor(set, { random = Math.random } = {}) {
    this.set = set;
    this.random = random;
    this.params = new Float32Array(set.poseparams.length);
    this.reset();
  }

  reset() {
    this.o = null;
    this.vel = [0, 0, 0];
    this.speed = 0;
    this.feetYaw = null;
    this.eyeYaw = 0;
    this.pitch = 0;
    this.duck = 0;
    this.ground = true;
    this.airTime = 0;
    this.fallSpeed = 0;
    this.item = 'knife';
    this.moveCycle = 0;
    this.moveWeight = 0;
    this.moveYaw = 0;
    this.aliveCycle = this.random();
    this.lean = [0, 0];
    this.swing = 0;
    this.action = new Layer();
    this.air = new Layer();
    this.land = new Layer();
    this.adjust = new Layer();
    this.flinch = new Layer();
    this.airWeight = 0;
    this.ladder = null;
    this.ladderWeight = 0;
    this.ladderCycle = 0;
  }

  get group() { return ITEM_GROUP[this.item] ?? 'knife'; }

  modifiers() {
    const m = [this.group];
    if (this.duck > 0.55) m.push('crouch');
    if (this.speed > 25) m.push('moving');
    return m;
  }

  // input: { o: [x, y, z] game units, y up; yaw, pitch degrees (the game's: yaw 0 faces -z, left positive;
  //          pitch up positive); duck 0..1 or bool; ground bool (optional: judged from height otherwise);
  //          item 'knife' | 'taser' | 'healthshot' | 'bumpmine' }
  update(dt, input) {
    if (!(dt > 0)) return;
    dt = Math.min(dt, 0.1);
    const set = this.set, o = input.o;
    if (this.o && Math.hypot(o[0] - this.o[0], o[1] - this.o[1], o[2] - this.o[2]) > 192) this.o = null;  // teleport
    if (!this.o) {
      this.o = [...o];
      this.feetYaw ??= input.yaw;
    }
    const raw = [(o[0] - this.o[0]) / dt, (o[1] - this.o[1]) / dt, (o[2] - this.o[2]) / dt];
    this.o = [...o];
    const k = 1 - Math.exp(-dt / 0.06);                  // network positions come in steps: smooth a little
    const accel = [(raw[0] - this.vel[0]) * k / dt, (raw[2] - this.vel[2]) * k / dt];
    for (let i = 0; i < 3; i++) this.vel[i] += (raw[i] - this.vel[i]) * k;
    this.speed = Math.hypot(this.vel[0], this.vel[2]);
    this.eyeYaw = input.yaw;
    this.pitch = input.pitch ?? 0;
    // a number is the duck amount (m_flDuckAmount); a bool (older servers) eases in at an estimated rate
    this.duck = typeof input.duck === 'number' ? clamp(input.duck, 0, 1)
      : approach(input.duck ? 1 : 0, this.duck, DUCK_RATE * dt);
    const item = ITEM_GROUP[input.item] ? input.item : this.item;
    if (item !== this.item) { this.item = item; this.event('deploy'); }

    // on the ground or not
    const wasGround = this.ground;
    // on a ladder: input.ladder is the yaw of facing it (the game's convention); no jumping or falling there
    this.ladder = typeof input.ladder === 'number' && Number.isFinite(input.ladder) ? input.ladder : null;
    this.ground = this.ladder !== null || (input.ground ?? !(Math.abs(this.vel[1]) > 40));
    if (!this.ground) {
      this.airTime += dt;
      this.fallSpeed = Math.max(this.fallSpeed, -this.vel[1]);
      if (wasGround) {
        const jumping = this.vel[1] > 0;
        this.air.start(set, set.select(jumping ? 'ACT_CSGO_JUMP' : 'ACT_CSGO_FALL', this.modifiers(), this.random));
        this.air.jumped = jumping;
      }
    } else if (!wasGround) {
      if (this.airTime > 0.1) {
        const act = this.fallSpeed > LAND_HEAVY_SPEED ? 'ACT_CSGO_LAND_HEAVY' : 'ACT_CSGO_LAND_LIGHT';
        this.land.start(set, set.select(act, this.modifiers(), this.random));
      }
      this.airTime = 0;
      this.fallSpeed = 0;
    }

    // feet yaw: follows the eyes while moving, stays planted standing until the body turns past its range
    // (estimates of CS:GO's feel; the range is the model's body_yaw range)
    const walkTop = (itemById(this.item)?.speed ?? 250) * WALK_FRACTION;
    const crouchTop = (itemById(this.item)?.speed ?? 250) * DUCK_FRACTION;
    const walkPortion = clamp(this.speed / walkTop, 0, 1);
    const crouchPortion = clamp(this.speed / crouchTop, 0, 1);
    const before = this.feetYaw;
    if (this.ladder !== null) this.feetYaw = approachAngle(this.ladder, this.feetYaw, dt * 720);
    else if (this.speed > 5 || !this.ground) {
      this.feetYaw = approachAngle(this.eyeYaw, this.feetYaw, dt * (100 + 260 * walkPortion));
    }
    const twist = angle(this.eyeYaw - this.feetYaw);
    if (Math.abs(twist) > MAX_BODY_YAW && this.ladder === null) {
      this.feetYaw = angle(this.eyeYaw - Math.sign(twist) * MAX_BODY_YAW);
      if (this.speed <= 5 && this.ground && this.adjust.seq < 0) {
        this.adjust.start(set, set.select('ACT_CSGO_IDLE_TURN_BALANCEADJUST', this.modifiers(), this.random));
      }
    }
    if (this.speed <= 5 && this.moveWeight > 0.5 && this.ground && this.adjust.seq < 0) {
      this.adjust.start(set, set.select('ACT_CSGO_IDLE_ADJUST_STOPPEDMOVING', this.modifiers(), this.random));
    }
    this.turnRate = before === null ? 0 : angle(this.feetYaw - before) / dt;

    // movement: direction against the feet, speed, the walk / run / crouch blend, and the cycle by distance
    if (this.speed > 5) {
      const velYaw = Math.atan2(-this.vel[0], -this.vel[2]) * 180 / Math.PI;
      const target = angle(velYaw - this.feetYaw + 180);            // the move grid has forward at +-180
      this.moveYaw = this.moveWeight < 0.05 ? target : approachAngle(target, this.moveYaw, dt * 720);
    }
    const run = clamp((this.speed - walkTop) / Math.max(1, (itemById(this.item)?.speed ?? 250) - walkTop), 0, 1);
    const moving = this.duck * crouchPortion + (1 - this.duck) * walkPortion;
    this.moveWeight = approach(this.ground && this.ladder === null ? moving : 0, this.moveWeight, dt * 8);
    const P = this.params, sp = (n, v) => set.setParam(P, n, v);
    sp('move_yaw', this.moveYaw);
    sp('move_blend_crouch', this.duck > 0 ? 1 : 0);
    sp('move_blend_walk', 1 - this.duck);
    sp('move_blend_run', (1 - this.duck) * run);
    const moveSeq = this.moveSequence();
    const dist = moveSeq >= 0 ? cycleDistance(set, moveSeq, P) : 0;
    if (dist > 0) this.moveCycle = (this.moveCycle + dt * this.speed / dist) % 1;

    // aim: body yaw and pitch, and which stance's aim matrix
    sp('body_yaw', clamp(angle(this.eyeYaw - this.feetYaw), -MAX_BODY_YAW, MAX_BODY_YAW));
    sp('body_pitch', -clamp(this.pitch, -89, 89));
    sp('aim_blend_stand_idle', 1);
    sp('aim_blend_stand_walk', (1 - this.duck) * walkPortion * (1 - run));
    sp('aim_blend_stand_run', (1 - this.duck) * run);
    sp('aim_blend_crouch_idle', this.duck);
    sp('aim_blend_crouch_walk', this.duck * crouchPortion);
    sp('speed', walkPortion);
    sp('stand', 1 - this.duck);

    // airborne: the jump (or fall) layer, with the fall blend growing on the way down
    this.airWeight = approach(this.ground ? 0 : 1, this.airWeight, dt * (this.ground ? 10 : 6));

    // ladder: ladder_climb's grid by the climbing direction on the ladder (up = the N column at 180, right at 90)
    // and speed (200 u/s, the climb speed, is the fast row); its cycle goes by the climbed distance
    this.ladderWeight = approach(this.ladder !== null ? 1 : 0, this.ladderWeight, dt * 6);
    if (this.ladder !== null) {
      const y = this.ladder * Math.PI / 180, right = this.vel[0] * Math.cos(y) - this.vel[2] * Math.sin(y);
      const up = this.vel[1], climb = Math.hypot(up, right);
      if (climb > 5) sp('ladder_yaw', angle(180 - Math.atan2(right, up) * 180 / Math.PI));
      sp('ladder_speed', clamp(climb / 200, 0, 1));
      const si = set.seq('ladder_climb'), dist = si >= 0 ? cycleDistance(set, si, P) : 0;
      if (dist > 0) this.ladderCycle = (this.ladderCycle + dt * climb / dist) % 1;
    }
    if (this.air.seq >= 0) {
      this.air.age += dt;
      this.air.cycle = Math.min(1, this.air.cycle + dt * this.air.rate);
      if (this.ground && this.airWeight <= 0) this.air.stop();
    }
    sp('jump_fall', clamp(this.air.jumped ? (this.airTime - 0.25) / 0.5 : 1, 0, 1));
    this.land.advanceOnce(set, dt);
    if (this.land.seq >= 0) this.land.weight *= 1 - this.moveWeight * 0.5;
    this.action.advanceOnce(set, dt);
    this.adjust.advanceOnce(set, dt);
    this.flinch.advanceOnce(set, dt);

    // lean into acceleration (estimate of strength); lean_yaw is the direction of the push against the feet
    const kl = 1 - Math.exp(-dt / 0.2);
    this.lean[0] += (accel[0] - this.lean[0]) * kl;
    this.lean[1] += (accel[1] - this.lean[1]) * kl;
    const push = Math.hypot(...this.lean);
    if (push > 1) {
      const pushYaw = Math.atan2(-this.lean[0], -this.lean[1]) * 180 / Math.PI;
      sp('lean_yaw', angle(pushYaw - this.feetYaw + 180));
    }
    this.leanWeight = this.ground ? clamp(push / 1500, 0, 1) : 0;

    this.aliveCycle = (this.aliveCycle + dt / Math.max(0.1, set.sequences[this.aliveSequence()]?.duration || 6)) % 1;
  }

  // the movement sequence of the item group: move_knife, move_grenade, move_c4; the pistol group uses plain move
  moveSequence() {
    const si = this.set.seq(`move_${this.group}`);
    return si >= 0 ? si : this.set.seq('move');
  }

  aliveSequence() {
    this.alive ??= {};
    return (this.alive[this.group] ??= this.set.select('ACT_CSGO_ALIVE_LOOP', [this.group], () => 0));
  }

  // 'deploy' (item drawn), 'fire' ({ alt }), 'hurt'
  event(type, { alt = false } = {}) {
    const set = this.set, mods = this.modifiers();
    if (type === 'deploy') {
      const si = set.select('ACT_CSGO_DEPLOY', mods, this.random);
      if (si >= 0 && set.sequences[si].modifiers.includes(this.group)) this.action.start(set, si);
      else this.action.stop();
    } else if (type === 'fire') {
      let act = alt ? 'ACT_CSGO_FIRE_SECONDARY' : 'ACT_CSGO_FIRE_PRIMARY';
      if (this.group === 'knife' && !alt) {
        // the knife's swings take turns between its two primary sequences
        this.swing ^= 1;
        if (this.swing) act = 'ACT_CSGO_FIRE_PRIMARY_OPT_1';
      }
      // only a sequence made for this item group: the health shot (c4 group) has no firing sequence
      if (!set.hasModifier(act, this.group)) return;
      this.action.start(set, set.select(act, mods, this.random));
    } else if (type === 'hurt') {
      this.flinch.start(set, set.select('ACT_CSGO_FLINCH', mods, this.random));
    }
  }

  // the pose now, as local Source transforms of the rig's model bones
  evaluate(rig, out = rig.pose()) {
    const set = this.set, P = this.params;
    rig.bind(out);
    const g = this.group;
    accumulatePose(rig, out, set.seq(`${g}_aim`), 0, P, 1);
    if (this.action.seq >= 0) accumulatePose(rig, out, this.action.seq, this.action.cycle, P, this.action.weight);
    if (this.adjust.seq >= 0) accumulatePose(rig, out, this.adjust.seq, this.adjust.cycle, P, this.adjust.weight);
    if (this.air.seq >= 0) accumulatePose(rig, out, this.air.seq, this.air.cycle, P, this.airWeight);
    if (this.land.seq >= 0) accumulatePose(rig, out, this.land.seq, this.land.cycle, P, this.land.weight);
    if (this.ladderWeight > 0) accumulatePose(rig, out, set.seq('ladder_climb'), this.ladderCycle, P, this.ladderWeight);
    accumulatePose(rig, out, this.moveSequence(), this.moveCycle, P, this.moveWeight);
    if (this.leanWeight > 0) accumulatePose(rig, out, set.seq('lean'), 0, P, this.leanWeight);
    accumulatePose(rig, out, this.aliveSequence(), this.aliveCycle, P, 1);
    if (this.flinch.seq >= 0) accumulatePose(rig, out, this.flinch.seq, this.flinch.cycle, P, this.flinch.weight);
    return out;
  }
}
