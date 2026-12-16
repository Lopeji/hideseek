// Simple GoldSrc-like wading and swimming. Pure logic, no DOM: call applyWater instead of player.tick.
// Volumes are the boxes in web/data/<map>.json "water" (tools/collision.py).
import { vec3, set, copy, createTraceResult } from '../vendor/cs-movement/index.js';
import { updateDuck } from '../vendor/cs-movement/player/Duck/Duck.js';
import { stepMove } from '../vendor/cs-movement/player/StepMove/StepMove.js';
import { currentMaxSpeed } from '../vendor/cs-movement/player/CurrentMaxSpeed/CurrentMaxSpeed.js';

const WADE = 0.8, SWIM = 0.8;          // share of normal max speed
const ACCELERATE = 10, FRICTION = 4;
const SINK = 60, RISE = 100;           // u/s: no input, jump held
const LEDGE_JUMP = 316, LEDGE_TIME = 0.6, LEDGE_REACH = 24, LEDGE_UP = 56;   // 316 u/s rises 62
const trace = createTraceResult(), from = vec3(), to = vec3();

const within = (box, x, y, z) => x >= box.a[0] && x <= box.b[0] && y >= box.a[1] && y <= box.b[1] && z >= box.a[2] && z <= box.b[2];

// data: one map's collision data, or an arena's members [{data, offset}]
function wet(data, x, y, z) {
  if (Array.isArray(data)) return data.some(m => wet(m.data, x - m.offset[0], y - m.offset[1], z - m.offset[2]));
  return !!data?.water?.some(box => within(box, x, y, z));
}

// 0 dry, 1 feet, 2 waist, 3 eyes under
export function waterLevel(player, data) {
  const { x, y, z } = player.origin;
  if (!wet(data, x, y + 1, z)) return 0;
  if (!wet(data, x, y + player.maxs.y / 2, z)) return 1;
  return wet(data, x, y + player.eyeHeight, z) ? 3 : 2;
}

// one tick of the player, in or out of water
export function applyWater(player, data, dt) {
  player.waterJump = Math.max(0, (player.waterJump ?? 0) - dt);
  const level = waterLevel(player, data);
  const ladder = level >= 2 && player.world.ladderAt(player.origin, player.mins, player.maxs);
  if (level >= 2 && !ladder && !player.waterJump && !player.input.reset) return swim(player, dt, level);
  player.tick(dt);
  if (level !== 1 || !player.onGround) return;
  const v = player.velocity, speed = Math.hypot(v.x, v.z), max = WADE * currentMaxSpeed(player);
  if (speed > max) { v.x *= max / speed; v.z *= max / speed; }
}

// facing a wall with room above it: the way out onto a bank
function atLedge(player, fx, fz) {
  const o = player.origin, { mins, maxs, world } = player;
  set(to, o.x + fx * LEDGE_REACH, o.y, o.z + fz * LEDGE_REACH);
  if (world.trace(o, to, mins, maxs, trace).fraction === 1) return false;
  set(from, o.x, o.y + LEDGE_UP, o.z);
  set(to, to.x, from.y, to.z);
  return world.isPositionFree(from, mins, maxs) && world.trace(from, to, mins, maxs, trace).fraction === 1;
}

// PM_WaterMove: swim where you look, sink slowly when idle
function swim(player, dt, level) {
  copy(player.prevPos, player.currPos);
  player.prevEye = player.currEye;
  if (player.inputBound) {
    player.input.jump = player.keyJumpHeld || player.wheelJumpQueued;
    player.wheelJumpQueued = false;
  }
  player.time += dt;
  updateDuck(player, dt);

  const i = player.input, v = player.velocity;
  const yaw = player.yaw * Math.PI / 180, pitch = player.pitch * Math.PI / 180;
  const f = !!i.forward - !!i.back, s = !!i.right - !!i.left;
  let x = -Math.sin(yaw) * Math.cos(pitch) * f + Math.cos(yaw) * s;
  let y = Math.sin(pitch) * f;
  let z = -Math.cos(yaw) * Math.cos(pitch) * f - Math.sin(yaw) * s;
  const max = SWIM * currentMaxSpeed(player), length = Math.hypot(x, y, z);
  let wish = 0;
  if (length > 0) { wish = max; x /= length; y /= length; z /= length; }
  else if (!i.jump) { wish = SINK; y = -1; }

  const speed = Math.hypot(v.x, v.y, v.z), slowed = Math.max(0, speed - speed * FRICTION * dt);
  if (speed > 0) { const k = slowed / speed; v.x *= k; v.y *= k; v.z *= k; }
  const add = Math.min(ACCELERATE * wish * dt, wish - (v.x * x + v.y * y + v.z * z));
  if (add > 0) { v.x += x * add; v.y += y * add; v.z += z * add; }
  if (i.jump) v.y = RISE;
  if (i.jump && level === 2 && atLedge(player, -Math.sin(yaw), -Math.cos(yaw))) {
    v.y = LEDGE_JUMP;
    player.waterJump = LEDGE_TIME;
  }

  stepMove(player, dt);
  // standing on the bottom: needed so that ducking does not move the feet
  set(to, player.origin.x, player.origin.y - 2, player.origin.z);
  const floor = player.world.trace(player.origin, to, player.mins, player.maxs, trace);
  player.onGround = v.y <= 0 && floor.fraction < 1 && floor.normal?.y >= 0.7;
  player.fallVelocity = 0;       // water breaks a fall
  player.onLadder = null;
  player.landPunch = 0;
  player.oldJump = i.jump;
  player.contactsThisTick.clear();
  copy(player.currPos, player.origin);
  player.currEye = player.eyeHeight;
}
