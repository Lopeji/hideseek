// Doorway portal maths, no imports so it runs headless. Everything is in game units, Y up.
// A door is {pos:[x,y,z] (bottom centre), yaw, width, height}; yaw 0 looks -Z = walking INTO it.
// Door-local coords: l to the right, h above pos, s into the doorway (s < 0 is the room side).

const RAD = Math.PI / 180;
const EXIT = 0.5;       // how far in front of the exit plane you come out
const SINK = 24;        // feet may be this far below the doorway bottom
const BEHIND = 16;      // how far past the plane still counts when entering the opening from the side
const STEP_UP = 18;

export function toLocal(door, p) {
  const c = Math.cos(door.yaw * RAD), n = Math.sin(door.yaw * RAD);
  const x = p.x - door.pos[0], z = p.z - door.pos[2];
  return { l: x * c - z * n, h: p.y - door.pos[1], s: -x * n - z * c };
}

/** Degrees added to a view yaw when going in through `from` and out of `to`. */
export const yawDelta = (from, to) => to.yaw + 180 - from.yaw;

/** Column-major 4x4 taking world points near `from` to the matching points near `to`. */
export function pairMatrix(from, to) {
  const d = yawDelta(from, to) * RAD, c = Math.cos(d), n = Math.sin(d);
  const [x, y, z] = from.pos;
  return [
    c, 0, -n, 0,
    0, 1, 0, 0,
    n, 0, c, 0,
    to.pos[0] - (c * x + n * z), to.pos[1] - y, to.pos[2] - (-n * x + c * z), 1,
  ];
}

export function mapPoint(m, p) {
  return { x: m[0] * p.x + m[8] * p.z + m[12], y: p.y + m[13], z: m[2] * p.x + m[10] * p.z + m[14] };
}

export function mapDir(m, v) {
  return { x: m[0] * v.x + m[8] * v.z, y: v.y, z: m[2] * v.x + m[10] * v.z };
}

const inOpening = (door, q) => Math.abs(q.l) <= door.width / 2 && q.h >= -SINK && q.h <= door.height;

/** Did the move prev -> curr go into the doorway? */
export function entered(door, prev, curr) {
  const a = toLocal(door, prev), b = toLocal(door, curr);
  if (b.s < 0) return false;
  if (a.s < 0) {
    const t = -a.s / (b.s - a.s);
    return inOpening(door, { l: a.l + (b.l - a.l) * t, h: a.h + (b.h - a.h) * t });
  }
  // already past the plane (it stands 1 unit further from the wall than the player can go): slid in from
  // beside it, or the crossing was a tick earlier
  return a.s <= BEHIND && b.s <= BEHIND && inOpening(door, b);
}

const put = (v, p) => { v.x = p.x; v.y = p.y; v.z = p.z; };

// keep a mapped point on the room side of the exit door
function outside(door, p) {
  const s = toLocal(door, p).s;
  if (s > -EXIT) {
    const push = s + EXIT;
    p.x += Math.sin(door.yaw * RAD) * push;
    p.z += Math.cos(door.yaw * RAD) * push;
  }
  return p;
}

/** Moves the player through `from` to `to`, mutating its vectors in place. */
export function teleport(player, from, to) {
  const m = pairMatrix(from, to);
  const [origin, prev, curr] = [player.origin, player.prevPos, player.currPos].map(p => outside(to, mapPoint(m, p)));
  // the exit floor may be slightly higher than the doorway says
  if (player.world?.isPositionFree) {
    let free = false;
    for (let up = 0; up <= STEP_UP && !free; up++) {
      if (!player.world.isPositionFree({ x: origin.x, y: origin.y + up, z: origin.z }, player.mins, player.maxs)) continue;
      origin.y += up; prev.y += up; curr.y += up;
      free = true;
    }
    if (!free) return false;   // the exit is blocked: stay on this side rather than end up in a wall
  }
  put(player.origin, origin);
  put(player.prevPos, prev);
  put(player.currPos, curr);
  put(player.velocity, mapDir(m, player.velocity));
  if (player.landingVelocity) put(player.landingVelocity, mapDir(m, player.landingVelocity));
  player.yaw = (((player.yaw + yawDelta(from, to)) % 360) + 540) % 360 - 180;
  player.onLadder = null;
  return true;
}

export function crossPlayer(pairs, player) {
  for (const { a, b } of pairs) {
    for (const [from, to] of [[a, b], [b, a]]) {
      if (!entered(from, player.prevPos, player.currPos)) continue;
      return teleport(player, from, to);
    }
  }
  return false;
}
