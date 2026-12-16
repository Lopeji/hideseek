// Doors, breakables, buttons and teleports of a converted Source map (tools/vbsp.py), run by the rules of
// Source: CBaseDoor (doors.cpp: func_door, func_door_rotating), CPropDoorRotating (props.cpp), CBaseButton,
// CTriggerTeleport. Pure logic, shared by the game and the server. Game units, Y up, times in seconds.
//
// A door moves by its own settings: speed (units or degrees a second), wait / returndelay (seconds open before
// closing; -1 stays open), lip, movedir, distance, opendir and spawnflags. A door that is not broken is solid in
// whatever pose it is in; a moving door pushes the player along (pushDoor) and, when the player cannot be
// pushed, it is blocked: a func_door with a wait goes back, a prop door stops ajar (CBasePropDoor::Blocked).
import { World, vec3, createTraceResult } from '../vendor/cs-movement/index.js';

export const REACH = 100;   // how far +use reaches, from the eye
export const CLOSED = 'closed', OPENING = 'opening', OPEN = 'open', CLOSING = 'closing', AJAR = 'ajar', BROKEN = 'broken';
const STATES = [CLOSED, OPENING, OPEN, CLOSING, AJAR, BROKEN];
// spawnflags (doors.h, props.h)
const ONEWAY = 16, NO_AUTO_RETURN = 32, PUSE = 256, LOCKED = 2048, SILENT = 4096, USE_CLOSES = 8192, IGNORE_USE = 32768;
const ZERO = vec3();

// ---------------------------------------------------------------- poses
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// v turned by `degrees` (right hand) about the unit axis a
function turn(v, a, degrees) {
  const t = degrees * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), k = dot(a, v) * (1 - c);
  return [v[0] * c + (a[1] * v[2] - a[2] * v[1]) * s + a[0] * k,
    v[1] * c + (a[2] * v[0] - a[0] * v[2]) * s + a[1] * k,
    v[2] * c + (a[0] * v[1] - a[1] * v[0]) * s + a[2] * k];
}

const linear = d => d.kind === 'linear';
const bounds = corners => [0, 1, 2].map(k => Math.min(...corners.map(c => c[k])))
  .concat([0, 1, 2].map(k => Math.max(...corners.map(c => c[k]))));

// the door's brushes at `pos` (linear: 0..1 of its travel; turning: degrees from shut)
function setPose(d, pos) {
  d.pos = pos;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  d.world.solids = d.base.map(b => {
    let planes, corners;
    if (linear(d) || !pos) {
      const off = linear(d) ? d.move.map(m => m * pos) : [0, 0, 0];
      planes = b.p.map(([x, y, z, dist]) => [x, y, z, dist + x * off[0] + y * off[1] + z * off[2]]);
      corners = (b.v ?? [b.a, b.b]).map(v => v.map((c, k) => c + off[k]));
    } else {
      const p = d.pivot;
      planes = b.p.map(([x, y, z, dist]) => {
        const n = turn([x, y, z], d.axis, pos);
        return [...n, dist - dot([x, y, z], p) + dot(n, p)];
      });
      corners = b.v.map(v => turn(v.map((c, k) => c - p[k]), d.axis, pos).map((c, k) => c + p[k]));
      // the turned bounds as planes of their own: the axial bevels a box trace needs
      const box = bounds(corners);
      for (let k = 0; k < 3; k++) {
        const n = [0, 0, 0];
        n[k] = 1; planes.push([...n, box[3 + k]]);
        n[k] = -1; planes.push([...n, -box[k]]);
      }
    }
    const box = bounds(corners);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], box[k]); hi[k] = Math.max(hi[k], box[3 + k]); }
    return {
      planes: planes.map(([x, y, z, dist]) => ({ normal: vec3(x, y, z), dist })),
      min: vec3(box[0], box[1], box[2]), max: vec3(box[3], box[4], box[5]),
    };
  });
  d.world.rebuildIndex();
  d.box = { a: lo, b: hi };
}

function makeDoor(data) {
  const { solids, ...rest } = data;
  const d = { ...rest, base: solids, state: CLOSED, pos: 0, goal: 0, closeAt: null, user: null, world: new World() };
  d.gate ??= !!data.seekerGate;
  Object.defineProperty(d, 'open', { get: () => d.state !== CLOSED, enumerable: false });
  setPose(d, 0);
  return d;
}

export const doorCentre = d => d.box.a.map((a, k) => (a + d.box.b[k]) / 2);

// ---------------------------------------------------------------- the world
// Adds the doors, buttons and teleports of `datas` to a collision world. Events collect in world.doorEvents
// as {i, slot, pos} (a sound of door i: door.sounds[slot]) or {i, blocked: true}; the caller empties it.
export function withDoors(world, datas) {
  const doors = datas.flatMap(d => d.doors ?? []).map(makeDoor);
  world.doors = doors;
  world.buttons = datas.flatMap(d => d.buttons ?? []).map(b => ({ ...b, readyAt: 0 }));
  world.teleports = datas.flatMap(d => d.teleports ?? []).map(t => ({ ...t, enabled: t.enabled ?? true }));
  world.doorEvents = [];
  world.pending = [];
  const trace = world.trace.bind(world), free = world.isPositionFree.bind(world), tmp = createTraceResult();
  world.baseTrace = trace;
  if (!doors.length) return world;
  world.trace = (start, end, mins, maxs, out = createTraceResult()) => {
    trace(start, end, mins, maxs, out);
    const point = maxs.y - mins.y < 1;   // sight lines
    for (const d of doors) {
      if (d.state === BROKEN) continue;
      const r = d.world.trace(start, end, point ? ZERO : mins, point ? ZERO : maxs, tmp);
      if (r.fraction >= out.fraction && !(r.startSolid && !out.startSolid)) continue;
      out.fraction = Math.min(out.fraction, r.fraction); out.normal = r.normal;
      out.startSolid ||= r.startSolid; out.allSolid ||= r.allSolid;
      out.endPos.x = r.endPos.x; out.endPos.y = r.endPos.y; out.endPos.z = r.endPos.z;
    }
    return out;
  };
  world.isPositionFree = (origin, mins, maxs) => free(origin, mins, maxs)
    && doors.every(d => d.state === BROKEN || d.world.isPositionFree(origin, mins, maxs));
  return world;
}

function emit(world, i, slot) {
  const d = world.doors[i];
  if (d.sounds?.[slot] && !(d.flags & SILENT)) world.doorEvents.push({ i, slot, pos: doorCentre(d) });
}

// ---------------------------------------------------------------- moving
// CBaseDoor::DoorGoUp. A func_door_rotating turning about its yaw opens away from whoever used it
function goUp(world, i, user) {
  const d = world.doors[i];
  let goal = 1;
  if (d.kind === 'rotating') {
    let sign = 1;
    if (user && d.yawDoor && !(d.flags & ONEWAY)) {
      // Source's XY plane is (x, -z). vec: door to user; vnext: door to 10 units ahead of the user
      const vx = user.o[0] - d.pivot[0], vy = -(user.o[2] - d.pivot[2]), yaw = (user.yaw + 90) * Math.PI / 180;
      const nx = vx + Math.cos(yaw) * 10, ny = vy + Math.sin(yaw) * 10;
      if (vx * ny - vy * nx < 0) sign = -1;
    }
    goal = d.distance * sign;
  }
  d.user = user ?? d.user;
  d.goal = goal; d.state = OPENING; d.closeAt = null;
  emit(world, i, 'move');
}

function goDown(world, i) {
  const d = world.doors[i];
  d.goal = 0; d.state = CLOSING; d.closeAt = null;
  emit(world, i, d.sounds?.closeMove ? 'closeMove' : 'move');
}

// CPropDoorRotating::BeginOpening: away from the user when it may open both ways (opendir 0)
function propOpen(world, i, user) {
  const d = world.doors[i];
  let back = d.opendir === 2;
  if (d.opendir === 0 && user) back = dot(d.forward, user.o) > dot(d.forward, d.pivot);
  d.user = user ?? d.user;
  d.goal = back ? d.distance : -d.distance;
  d.state = OPENING; d.closeAt = null;
  emit(world, i, 'move');
}

function arrive(world, i, now) {
  const d = world.doors[i];
  if (d.state === OPENING) {
    d.state = OPEN;
    emit(world, i, d.kind === 'prop' ? 'open' : 'stop');
    // a toggling func_door stays; otherwise it comes back after `wait` seconds, unless that is -1
    const stays = d.kind !== 'prop' && d.flags & NO_AUTO_RETURN;
    d.closeAt = !stays && d.wait >= 0 ? now + d.wait : null;
  } else if (d.state === CLOSING) {
    d.state = CLOSED;
    emit(world, i, d.kind === 'prop' ? 'close' : d.sounds?.closeStop ? 'closeStop' : 'stop');
  }
}

// a moving door that could not push what is in its way (CBaseDoor::Blocked, CBasePropDoor::Blocked)
export function blockDoor(world, i) {
  const d = world.doors?.[i];
  if (!d || (d.state !== OPENING && d.state !== CLOSING) || d.forceClosed) return false;
  world.doorEvents.push({ i, blocked: true });
  if (d.kind === 'prop') { d.state = AJAR; d.goal = d.pos; d.closeAt = null; return true; }
  if (d.wait < 0) return false;            // it waits for the way to clear
  if (d.state === CLOSING) goUp(world, i, d.user); else goDown(world, i);
  return true;
}

// ---------------------------------------------------------------- using
// +use on door i by user = {o: feet [x, y, z], yaw}; true if it did something
export function useDoor(world, i, user, now = 0) {
  const d = world.doors?.[i];
  if (!d || d.breakable || d.state === BROKEN || d.flags & IGNORE_USE) return false;
  if (d.flags & LOCKED) { emit(world, i, 'locked'); return false; }
  if (d.kind === 'prop') {
    if (d.state === CLOSED || d.state === AJAR) { emit(world, i, 'unlocked'); propOpen(world, i, user); return true; }
    if (d.state === OPEN && d.flags & USE_CLOSES) { goDown(world, i); return true; }
    return false;
  }
  if (!(d.flags & PUSE)) return false;     // opened only by a button, a trigger or the game
  // CBaseDoor::Use: only when shut, or when open if it toggles
  if (d.state === CLOSED) { goUp(world, i, user); return true; }
  if (d.state === OPEN && d.flags & NO_AUTO_RETURN) { goDown(world, i); return true; }
  return false;
}

// an input from a button or the game: 'Open', 'Close', 'Toggle', 'Use', 'Break'
export function doorInput(world, i, input, user = null, now = 0) {
  const d = world.doors?.[i], kind = input.toLowerCase();
  if (!d || d.state === BROKEN) return false;
  if (kind === 'break') return breakDoor(world, i);
  if (d.breakable) return false;
  if (kind === 'use') return useDoor(world, i, user, now);
  const shut = d.state === CLOSED || d.state === CLOSING || d.state === AJAR;
  const open = kind === 'open' || (kind === 'toggle' && shut);
  if (open) {
    if (d.state === OPEN || d.state === OPENING) return false;
    if (d.kind === 'prop') propOpen(world, i, user); else goUp(world, i, user);
    return true;
  }
  if ((kind === 'close' || kind === 'toggle') && d.state !== CLOSED && d.state !== CLOSING) { goDown(world, i); return true; }
  return false;
}

export function breakDoor(world, i) {
  const d = world.doors?.[i];
  if (!d || !d.breakable || d.state === BROKEN) return false;
  d.state = BROKEN;
  emit(world, i, 'break');
  return true;
}

// a func_button pressed with +use: its OnPressed outputs fire after their delays
export function pressButton(world, i, user, now) {
  const b = world.buttons?.[i];
  if (!b || !b.use || now < b.readyAt) return false;
  b.readyAt = b.wait < 0 ? Infinity : now + b.wait;
  for (const o of b.outputs) world.pending.push({ at: now + o.delay, target: o.target, input: o.input, user });
  flush(world, now);
  return true;
}

// fires an input at every door and teleport called `target`; true if anything changed
export function fire(world, target, input, user, now) {
  let changed = false;
  world.doors.forEach((d, i) => { if (d.name && d.name === target) changed = doorInput(world, i, input, user, now) || changed; });
  for (const t of world.teleports) {
    if (!t.name || t.name !== target) continue;
    const kind = input.toLowerCase(), was = t.enabled;
    t.enabled = kind === 'toggle' ? !t.enabled : kind === 'enable' ? true : kind === 'disable' ? false : t.enabled;
    changed ||= was !== t.enabled;
  }
  return changed;
}

function flush(world, now) {
  if (!world.pending?.length) return;
  const due = world.pending.filter(p => p.at <= now);
  world.pending = world.pending.filter(p => p.at > now);
  for (const p of due) fire(world, p.target, p.input, p.user, now);
}

// ---------------------------------------------------------------- each tick
// Moves the doors. push(i, next) -> false when door i may not go to pose `next` (someone is stuck in the
// way). timers: whether open doors close by themselves here (in a match the server decides that).
export function stepDoors(world, now, dt, { push = null, timers = true } = {}) {
  if (!world.doors) return;
  flush(world, now);
  world.doors.forEach((d, i) => {
    if (timers && d.state === OPEN && d.closeAt !== null && now >= d.closeAt) goDown(world, i);
    if (d.state !== OPENING && d.state !== CLOSING) return;
    const rate = linear(d) ? d.speed / Math.max(Math.hypot(...d.move), 1e-6) : d.speed;
    const left = d.goal - d.pos, step = rate * dt;
    const next = Math.abs(left) <= step ? d.goal : d.pos + Math.sign(left) * step;
    if (push && !d.forceClosed && !push(i, next)) { blockDoor(world, i); return; }
    setPose(d, next);
    if (next === d.goal) arrive(world, i, now);
  });
}

// Where a player (feet at origin, hull mins/maxs) ends up when door i moves to pose `next`: the same origin
// if the door does not reach it, a pushed origin, or null if the door is blocked by the player. Source moves
// what a pusher touches along with it (physics_push.cpp): by the door's travel, or by its turn about the hinge.
export function pushDoor(world, i, next, origin, mins, maxs) {
  const d = world.doors[i], before = d.pos;
  setPose(d, next);
  try {
    if (d.world.isPositionFree(origin, mins, maxs)) return origin;
    let to;
    if (linear(d)) to = vec3(origin.x + d.move[0] * (next - before), origin.y + d.move[1] * (next - before), origin.z + d.move[2] * (next - before));
    else to = vec3(...turn([origin.x - d.pivot[0], origin.y - d.pivot[1], origin.z - d.pivot[2]], d.axis, next - before).map((c, k) => c + d.pivot[k]));
    if (world.isPositionFree(to, mins, maxs)) return to;
    if (!linear(d)) {
      // still in the sweep of the panel: off its face, away from the door's middle
      const c = doorCentre(d), ax = to.x - c[0], az = to.z - c[2], length = Math.hypot(ax, az) || 1;
      for (let s = 1; s <= 12; s++) {
        const p = vec3(to.x + ax / length * s, to.y, to.z + az / length * s);
        if (world.isPositionFree(p, mins, maxs)) return p;
      }
    }
    return null;
  } finally {
    setPose(d, before);
  }
}

// ---------------------------------------------------------------- aiming and teleports
function rayBox(from, dir, a, b, limit) {
  let near = 0, far = limit;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-9) { if (from[i] < a[i] || from[i] > b[i]) return null; continue; }
    const t = (a[i] - from[i]) / dir[i], u = (b[i] - from[i]) / dir[i];
    near = Math.max(near, Math.min(t, u)); far = Math.min(far, Math.max(t, u));
  }
  return near <= far ? near : null;
}

// what a player looking along `ahead` from `eye` would +use: {door: i} or {button: i}, or null.
// The nearest door or button the view hits within REACH, not behind a wall.
export function aimedUse(world, eye, ahead) {
  const start = vec3(...eye), end = vec3(...eye.map((v, k) => v + ahead[k] * REACH));
  const base = world.baseTrace ? world.baseTrace(start, end, ZERO, ZERO) : null;
  let best = null, bestAt = Math.min((base ? base.fraction : 1) * REACH + 2, REACH);
  const lo = vec3(-2, -2, -2), hi = vec3(2, 2, 2);
  (world.doors ?? []).forEach((d, i) => {
    if (d.gate || d.state === BROKEN) return;
    if (rayBox(eye, ahead, d.box.a.map(v => v - 4), d.box.b.map(v => v + 4), REACH) === null) return;
    const r = d.world.trace(start, end, lo, hi);
    const at = r.startSolid ? 0 : r.fraction * REACH;
    if (r.fraction < 1 && at <= bestAt) { best = { door: i }; bestAt = at; }
  });
  (world.buttons ?? []).forEach((b, i) => {
    if (!b.use) return;
    const at = rayBox(eye, ahead, b.centre.map((c, k) => c - b.size[k] / 2 - 2), b.centre.map((c, k) => c + b.size[k] / 2 + 2), REACH);
    if (at !== null && at <= bestAt) { best = { button: i }; bestAt = at; }
  });
  return best;
}

// the door a player looking along `ahead` from `eye` would use; -1 if none
export const aimedDoor = (doors, eye, ahead) => aimedUse({ doors }, eye, ahead)?.door ?? -1;

// where a player with feet at o gets teleported to, or null. `from`: a world from withDoors (its enabled
// teleports) or a list of map datas
export function teleportAt(from, o) {
  const list = Array.isArray(from) ? from.flatMap(d => d.teleports ?? []) : from.teleports ?? [];
  for (const { a, b, to, yaw, enabled } of list) {
    if (enabled === false) continue;
    if (o.x + 16 > a[0] && o.x - 16 < b[0] && o.y + 72 > a[1] && o.y < b[1] && o.z + 16 > a[2] && o.z - 16 < b[2]) {
      return { pos: to, yaw };
    }
  }
  return null;
}

// ---------------------------------------------------------------- network
// a door's state to send; apply it with setDoorState
export const doorState = (d, now) => ({ s: d.state, p: d.pos, g: d.goal, c: d.closeAt === null ? null : Math.max(0, d.closeAt - now) });

export function setDoorState(world, i, m, now) {
  const d = world.doors?.[i];
  if (!d || !m || !STATES.includes(m.s) || !Number.isFinite(m.p) || !Number.isFinite(m.g)) return;
  const was = d.state;
  if (m.s !== was) {                       // the sounds of the change, as if it happened here
    if (m.s === OPENING && d.kind === 'prop' && was !== AJAR) emit(world, i, 'unlocked');
    if (m.s === OPENING) emit(world, i, 'move');
    if (m.s === CLOSING) emit(world, i, d.sounds?.closeMove ? 'closeMove' : 'move');
    if (m.s === BROKEN) emit(world, i, 'break');
  }
  d.state = m.s; d.goal = m.g; d.closeAt = Number.isFinite(m.c) ? now + m.c : null;
  if (Math.abs(m.p - d.pos) > 1e-6) setPose(d, m.p);
}

// which teleports are on, to send; and to apply
export const teleportStates = world => (world.teleports ?? []).map(t => t.enabled);
export function setTeleportStates(world, list) {
  if (!Array.isArray(list)) return;
  (world.teleports ?? []).forEach((t, i) => { if (typeof list[i] === 'boolean') t.enabled = list[i]; });
}
