// Mechanics of converted Source maps (tools/vbsp.py): doors and breakable walls, the seekers' gate, teleports,
// and the CS game played on them: movement values, items, damage and the boost mine.
// Pure logic, shared by the game and the server. Game units, Y up.
import { World, vec3, createTraceResult, DEFAULT_SETTINGS } from '../vendor/cs-movement/index.js';

export const HIDE_SECONDS = 60, REACH = 100;

const asWorld = solids => {
  const world = new World();
  world.solids = solids.map(b => ({
    planes: b.p.map(([x, y, z, dist]) => ({ normal: vec3(x, y, z), dist })),
    min: vec3(...b.a), max: vec3(...b.b),
  }));
  return world;
};

// Adds the doors of `datas` to a world. doors[i] = {open, gate, breakable, centre, size}
export function withDoors(world, datas) {
  const doors = datas.flatMap(d => d.doors ?? []).map(d => ({
    open: false, gate: d.seekerGate, breakable: d.breakable, centre: d.centre, size: d.size, world: asWorld(d.solids),
  }));
  if (!doors.length) return world;
  const trace = world.trace.bind(world), free = world.isPositionFree.bind(world), tmp = createTraceResult();
  world.doors = doors;
  world.trace = (start, end, mins, maxs, out = createTraceResult()) => {
    trace(start, end, mins, maxs, out);
    const point = maxs.y - mins.y < 1;   // sight lines
    for (const d of doors) {
      if (d.open) continue;
      const r = d.world.trace(start, end, point ? vec3() : mins, point ? vec3() : maxs, tmp);
      if (r.fraction >= out.fraction) continue;
      out.fraction = r.fraction; out.normal = r.normal; out.startSolid ||= r.startSolid; out.allSolid ||= r.allSolid;
      out.endPos.x = r.endPos.x; out.endPos.y = r.endPos.y; out.endPos.z = r.endPos.z;
    }
    return out;
  };
  world.isPositionFree = (origin, mins, maxs) => free(origin, mins, maxs)
    && (maxs.y === mins.y || doors.every(d => d.open || d.world.isPositionFree(origin, mins, maxs)));
  return world;
}

// the door a player looking along `ahead` from `eye` would use; -1 if none
export function aimedDoor(doors, eye, ahead) {
  let best = -1, bestDist = REACH;
  doors.forEach((d, i) => {
    if (d.gate || (d.breakable && d.open)) return;
    const half = [d.size[0] / 2, d.size[1] / 2, d.size[2] / 2];
    // a few points along the view: the first one near the door box wins
    for (let t = 0; t < bestDist; t += 8) {
      const off = d.centre.map((c, k) => Math.max(Math.abs(eye[k] + ahead[k] * t - c) - half[k], 0));
      if (Math.hypot(...off) < 6) { best = i; bestDist = t; break; }
    }
  });
  return best;
}

// where a player with feet at o gets teleported to, or null
export function teleportAt(datas, o) {
  for (const data of datas) {
    for (const { a, b, to, yaw } of data.teleports ?? []) {
      if (o.x + 16 > a[0] && o.x - 16 < b[0] && o.y + 72 > a[1] && o.y < b[1] && o.z + 16 > a[2] && o.z - 16 < b[2]) {
        return { pos: to, yaw };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- the CS game

// converted Source maps carry their own brushes
export const isCsGame = datas => datas.some(d => !!d.solids?.length);

// CS:GO's cvars where they differ from the library defaults. The rest
// (sv_accelerate 5.5, sv_friction 5.2, sv_stopspeed 80, sv_gravity 800, hull 72, eye 64) already match.
export const CS_MOVEMENT = {
  sensitivity: 2,
  airAccelerate: 12,
  autobhop: false,                              // jump on the press: wheel or a timed Space
  bhopSpeedClamp: true,                         // sv_enablebunnyhopping 0
  runSpeed: 250, walkSpeed: 130, crouchSpeed: 85,   // knife; walk 52 %, crouch 34 %
  jumpHeight: 57,                               // sv_jump_impulse 301.99
  duckHeight: 54, eyeDuck: 46.04,
};

export const movementSettings = cs => ({ ...structuredClone(DEFAULT_SETTINGS), ...(cs ? CS_MOVEMENT : {}) });

export const MAX_HEALTH = 100;
// slot order. speed: max run speed holding it. max/recharge: uses held and seconds to get one back.
// role: who may use it in a round (in the lobby and alone, everything works)
// draw: seconds after taking it out before it works (the length of the view model's draw)
export const ITEMS = [
  { id: 'knife', name: 'Knife', speed: 250, draw: 0.5 },
  { id: 'taser', name: 'Zeus', speed: 220, draw: 0.85, max: 1, recharge: 30, role: 'seeker' },
  { id: 'healthshot', name: 'Health shot', speed: 250, draw: 0.85, max: 1, recharge: 45, role: 'hider' },
  { id: 'bumpmine', name: 'Boost mine', speed: 245, draw: 0.5, max: 2, recharge: 25 },
];
// reach is from the eye to the victim's hull grown by `margin` (CS traces a small box)
export const KNIFE = {
  slash: { damage: 40, back: 90, reach: 48, interval: 0.45 },
  stab: { damage: 65, back: 180, reach: 32, interval: 1.0 },
};
export const HIT_MARGIN = 16;
export const ZEUS = { damage: 500, range: 190, margin: 4, interval: 1 };
export const SHOT = { heal: 50, delay: 1.5, speed: 1.2, boost: 4, interval: 1.9 };
export const MINE = { up: 560, forward: 150, arm: 0.6, radius: 36, height: 40, throwSpeed: 450, interval: 0.8 };

export const itemById = id => ITEMS.find(i => i.id === id) ?? null;
export const allowed = (id, role) => !!itemById(id) && (!itemById(id).role || !role || itemById(id).role === role);

// what one player carries. Times are seconds on the caller's clock.
export const newKit = () => ({
  health: MAX_HEALTH, ready: 0,
  stock: Object.fromEntries(ITEMS.filter(i => i.max).map(i => [i.id, i.max])), since: {},
});

export function recharge(kit, now) {
  for (const { id, max, recharge: seconds } of ITEMS) {
    if (!max) continue;
    if (kit.stock[id] >= max) { delete kit.since[id]; continue; }
    kit.since[id] ??= now;
    while (kit.stock[id] < max && now - kit.since[id] >= seconds) { kit.stock[id]++; kit.since[id] += seconds; }
    if (kit.stock[id] >= max) delete kit.since[id];
  }
}

// how far along the next use of each item is, 0..1
export const fill = (kit, now) => Object.fromEntries(ITEMS.filter(i => i.max).map(i =>
  [i.id, kit.since[i.id] === undefined ? 1 : Math.min(1, Math.max(0, (now - kit.since[i.id]) / i.recharge))]));

// uses `id` once (knife: kind is 'slash' or 'stab'); false while busy or empty. slack forgives network jitter
export function spend(kit, id, now, kind = 'slash', slack = 0) {
  recharge(kit, now);
  const item = itemById(id);
  if (!item || now < kit.ready - slack) return false;
  if (item.max) {
    if (!(kit.stock[id] >= 1)) return false;
    kit.stock[id]--;
    kit.since[id] ??= now;
  }
  kit.ready = now + (id === 'knife' ? KNIFE[kind].interval : { taser: ZEUS, healthshot: SHOT, bumpmine: MINE }[id].interval);
  return true;
}

export function aimDir(yaw, pitch) {
  const y = yaw * Math.PI / 180, p = pitch * Math.PI / 180;
  return [-Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)];
}

// distance along the ray to the box a..b, or null
function rayBox(from, dir, a, b) {
  let near = 0, far = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-9) {
      if (from[i] < a[i] || from[i] > b[i]) return null;
      continue;
    }
    const t = (a[i] - from[i]) / dir[i], u = (b[i] - from[i]) / dir[i];
    near = Math.max(near, Math.min(t, u));
    far = Math.min(far, Math.max(t, u));
  }
  return near <= far ? near : null;
}

// nothing solid (closed doors included) between two points
export function clearLine(world, from, to) {
  const r = world.trace(vec3(...from), vec3(...to), vec3(0, -18, 0), vec3(0, -17.99, 0));
  return !r.startSolid && r.fraction >= 1;
}

// who an attack from `eye` along `dir` hits: the nearest of targets [{o: feet [x,y,z], duck}], or null
export function findVictim(world, eye, dir, targets, reach, margin = HIT_MARGIN) {
  let best = null, bestAt = Infinity;
  for (const target of targets) {
    const [x, y, z] = target.o, top = y + (target.duck ? CS_MOVEMENT.duckHeight : 72);
    const t = rayBox(eye, dir, [x - 16 - margin, y - margin, z - 16 - margin], [x + 16 + margin, top + margin, z + 16 + margin]);
    if (t === null || t > reach || t >= bestAt) continue;
    // the grown box may reach into a wall: look for a clear line to a point of the player's own hull
    const lo = [x - 14, y + 2, z - 14], hi = [x + 14, top - 2, z + 14];
    const near = eye.map((v, i) => Math.min(hi[i], Math.max(lo[i], v + dir[i] * (t + margin))));
    if (!clearLine(world, eye, near)) continue;
    best = target;
    bestAt = t;
  }
  return best;
}

// is the attacker behind the victim? (CS: victim's facing and the way to it agree)
export function isBackstab(from, to, victimYaw) {
  const dx = to[0] - from[0], dz = to[2] - from[2], length = Math.hypot(dx, dz) || 1, y = victimYaw * Math.PI / 180;
  return (-Math.sin(y) * dx - Math.cos(y) * dz) / length > 0.475;
}

// the flight of a thrown mine: {pos, path, time} once it lies on a floor, or null if it never does
export function throwMine(world, eye, dir, carried = [0, 0, 0]) {
  const v = dir.map((d, i) => d * MINE.throwSpeed + carried[i]), dt = 1 / 32, zero = vec3();
  v[1] += 80;
  let p = [...eye];
  const path = [[...p]];
  for (let time = dt; time <= 3; time += dt) {
    const q = [p[0] + v[0] * dt, p[1] + v[1] * dt - 400 * dt * dt, p[2] + v[2] * dt];
    v[1] -= 800 * dt;
    const r = world.trace(vec3(...p), vec3(...q), zero, zero);
    if (r.startSolid) return null;
    if (r.fraction < 1) {
      p = [r.endPos.x, r.endPos.y, r.endPos.z];
      if (r.normal.y >= 0.7) { path.push(p); return { pos: p, path, time }; }
      // a wall or ceiling: it drops straight down from there
      p = [p[0] + r.normal.x * 4, p[1] + r.normal.y * 4, p[2] + r.normal.z * 4];
      v[0] = v[2] = 0;
      v[1] = Math.min(v[1], 0);
    } else p = q;
    path.push(p);
  }
  return null;
}

// did feet moving from `from` to `to` step on a mine lying at `pos`?
export function touchesMine(pos, from, to) {
  let d = [0, 1, 2].map(i => to[i] - from[i]);
  if (Math.hypot(...d) > 256) { from = to; d = [0, 0, 0]; }   // a teleport, not a walk
  const flat = d[0] * d[0] + d[2] * d[2];
  const t = flat ? Math.min(1, Math.max(0, ((pos[0] - from[0]) * d[0] + (pos[2] - from[2]) * d[2]) / flat)) : 1;
  const at = [0, 1, 2].map(i => from[i] + d[i] * t);
  const up = at[1] - pos[1];
  return Math.hypot(at[0] - pos[0], at[2] - pos[2]) <= MINE.radius && up >= -8 && up <= MINE.height;
}

// throws a player into the air, a little further along the way they were going (or looking)
export function launch(velocity, yaw) {
  const speed = Math.hypot(velocity.x, velocity.z), y = yaw * Math.PI / 180;
  const dx = speed > 30 ? velocity.x / speed : -Math.sin(y), dz = speed > 30 ? velocity.z / speed : -Math.cos(y);
  velocity.x += dx * MINE.forward;
  velocity.z += dz * MINE.forward;
  velocity.y = MINE.up;
}
