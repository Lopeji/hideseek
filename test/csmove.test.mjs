// CS:GO movement values on the converted Source map game, headless:  node test/csmove.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HullWorld } from '../web/js/hullworld.js';
import { movementSettings, isCsGame, launch, MINE } from '../web/js/house.js';
import { PlayerController, vec3 } from '../web/vendor/cs-movement/index.js';

const DT = 1 / 128;
const box = (a, b) => ({
  p: [0, 1, 2].flatMap(i => [1, -1].map(sign => {
    const plane = [0, 0, 0, sign > 0 ? b[i] : -a[i]];
    plane[i] = sign;
    return plane;
  })), a, b,
});
// a flat floor with its top at y = 0, plus whatever else
const world = (...more) => new HullWorld({ solids: [box([-20000, -64, -20000], [20000, 0, 20000]), ...more], stand: [], duck: [], ladders: [] });
const make = (w = world(), cs = true) => {
  const p = new PlayerController(w, movementSettings(cs), vec3(0, 1, 0));
  run(p, 1);
  assert.ok(p.onGround);
  return p;
};
function run(p, seconds) { for (let i = 0; i < Math.round(seconds / DT); i++) p.tick(DT); }
const near = (value, want, slack, what) => assert.ok(Math.abs(value - want) <= slack, `${what}: ${value}, wanted ${want}`);

// speeds
let p = make();
p.input.forward = true;
run(p, 0.25);
assert.ok(p.horizontalSpeed > 150 && p.horizontalSpeed < 250, `accelerating: ${p.horizontalSpeed}`);
run(p, 1);
near(p.horizontalSpeed, 250, 0.5, 'run');
p.input.walk = true;
run(p, 1);
near(p.horizontalSpeed, 130, 2, 'walk');
p.input.walk = false;
p.input.duck = true;
run(p, 1);
near(p.horizontalSpeed, 85, 1, 'crouch');
assert.equal(p.maxs.y, 54);
near(p.eyeHeight, 46.04, 0.01, 'duck eye');
p.input.duck = false;
run(p, 1);
assert.equal(p.maxs.y, 72);
near(p.eyeHeight, 64.09, 0.01, 'stand eye');

// friction: from a run to a stop in well under half a second
p.input.forward = false;
run(p, 0.5);
assert.equal(p.horizontalSpeed, 0, 'stops');

// jump apex
function jump(player, { duck = false } = {}) {
  const base = player.origin.y;
  let peak = base;
  player.input.jump = true;
  for (let i = 0; i < 1 / DT; i++) {
    player.tick(DT);
    player.input.jump = false;
    if (duck && i === 2) player.input.duck = true;
    peak = Math.max(peak, player.origin.y);
  }
  player.input.duck = false;
  return peak - base;
}
const apex = jump(make());
near(apex, 57, 2, 'jump apex');
near(jump(make(), { duck: true }), apex + 9, 1.5, 'crouch jump lifts the feet');

// a ledge 63 high: too high to jump, not too high to crouch-jump
for (const duck of [false, true]) {
  const player = make(world(box([-200, 0, -600], [200, 63, -150])));
  player.input.forward = true;
  while (player.origin.z > -80) player.tick(DT);
  player.input.jump = true;
  for (let i = 0; i < 1.2 / DT; i++) {
    player.tick(DT);
    player.input.jump = false;
    if (duck && i === 8) player.input.duck = true;
  }
  assert.equal(player.origin.y > 62, duck, `63 u ledge, crouch ${duck}: feet at ${player.origin.y}`);
}

// holding jump does not hop again (sv_autobunnyhopping 0)
p = make();
let hops = 0, air = false;
p.input.jump = true;
for (let i = 0; i < 2 / DT; i++) { p.tick(DT); if (air && p.onGround) hops++; air = !p.onGround; }
assert.equal(hops, 1, 'one hop while held');

// air strafing while bhopping: a press on the tick of each landing, mouse turning with the strafe key
function bhop(settings = {}) {
  const player = make();
  Object.assign(player.settings, settings);
  player.input.forward = true;
  run(player, 1);
  let top = 0, takeoffs = 0, side = 1, was = true;
  const landings = [];
  for (let i = 0; i < 8 / DT; i++) {
    player.input.jump = player.onGround && i % 2 === 0;
    if (player.onGround && !was) { side = -side; landings.push(player.horizontalSpeed); takeoffs++; }
    was = player.onGround;
    player.input.forward = player.onGround && takeoffs === 0;
    player.input.right = side > 0;
    player.input.left = side < 0;
    if (!player.onGround) player.yaw -= side * 90 * DT;
    player.tick(DT);
    top = Math.max(top, player.horizontalSpeed);
  }
  return { top, takeoffs, landings, end: player.horizontalSpeed };
}
const chain = bhop();
assert.ok(chain.takeoffs >= 8, `bhop takeoffs: ${chain.takeoffs}`);
assert.ok(chain.top > 265, `air strafing gains speed: ${chain.top}`);
assert.ok(chain.landings.slice(2).every(v => v > 250), `speed kept across hops: ${chain.landings.map(Math.round)}`);

// airaccelerate 12, not the 100 of the other maps
assert.equal(movementSettings(true).airAccelerate, 12);

// the boost mine throws a standing player high
p = make();
launch(p.velocity, 0);
let peak = 0;
for (let i = 0; i < 2 / DT; i++) { p.tick(DT); peak = Math.max(peak, p.origin.y); }
near(peak, MINE.up ** 2 / 1600, 8, 'mine launch height');
assert.ok(p.origin.z < -100, 'and forwards, the way they looked');

const read = name => JSON.parse(readFileSync(new URL(`../web/data/${name}.json`, import.meta.url)));
assert.ok(isCsGame([read('seek_house')]), 'the map is recognised as a converted Source map');

console.log(`csmove ok: jump ${apex.toFixed(1)} u, bhop top ${chain.top.toFixed(0)} u/s over ${chain.takeoffs} hops`);
