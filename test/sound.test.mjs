import assert from 'node:assert/strict';
import { createSound, surfaceOf, STEP_INTERVAL } from '../web/js/sound.js';

let ctx, starts = 0;
const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} });
const node = () => ({ connect() {}, start() { starts++; }, stop() {}, gain: param(), pan: param(), frequency: param() });
class FakeContext {
  constructor() { ctx = this; this.currentTime = 0; this.sampleRate = 8000; this.destination = {}; }
  createBuffer(c, n) { return { getChannelData: () => new Float32Array(n) }; }
  createGain = node; createStereoPanner = node; createBiquadFilter = node; createBufferSource = node; createOscillator = node;
}

const sound = createSound({ AudioContext: FakeContext });
sound.player(1, [0, 0, 0], true, 250, false);   // locked: nothing, no throw
sound.unlock();
sound.listener([0, 64, 0], 0);

// runs `seconds` at 100 frames per second and returns how many sounds started
function run(id, seconds, { pos = [0, 0, 0], ground = true, speed = 250, quiet = false } = {}) {
  const before = starts;
  for (let i = 0; i < seconds * 100; i++) {
    ctx.currentTime += 0.01;
    sound.player(id, pos, ground, speed, quiet);
  }
  return starts - before;
}

assert.ok(Math.abs(run(1, 3.2) - 3.2 / STEP_INTERVAL) <= 1, 'running steps');
assert.equal(run(2, 2, { quiet: true }), 0, 'walk or crouch');
assert.equal(run(3, 2, { speed: 100 }), 0, 'slow');
assert.equal(run(4, 2, { pos: [5000, 0, 0] }), 0, 'out of earshot');
assert.equal(run(5, 0.5, { ground: false }), 0, 'airborne');
assert.equal(run(5, 0.01, { quiet: true }), 1, 'landing is heard');
run(6, 0.05, { ground: false });
assert.equal(run(6, 0.01, { speed: 0 }), 0, 'stair blip');
const before = starts;
sound.event('countdown');
sound.event('end');
assert.equal(starts - before, 4);
// footstep surface from the map's texture names
for (const [name, surface] of [
  ['wood/floor02#2', 'wood'], ['nature/blend_grass_grass_02#43', 'grass'], ['de_train/train_metalgrate_01#42', 'metalgrate'],
  ['metal/metalfence003a#44', 'chainlink'], ['metal/metalvent001a#70', 'duct'], ['metal/citadel_tilefloor016a#54', 'tile'],
  ['glass/offwndwb_break_snow#34', 'tile'], ['concrete/vertigo_concretewalla#37', 'concrete'], ['de_chateau/floor03#68', 'wood'],
  ['concrete/blend_milwall002_concretefloor012a#5', 'concrete'], ['de_burger/bank_lockers#73', 'metal'], ['dev/dev_water2#29', 'wade'],
  ['leaf:cluster#95', 'foliage'], ['', 'concrete'],
]) assert.equal(surfaceOf(name), surface, name);
console.log('sound ok');
