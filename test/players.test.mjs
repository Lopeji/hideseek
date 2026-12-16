// Third-person player animation (web/js/playeranim.js) on the exported CS:GO animsets:  node test/players.test.mjs
// Needs web/models/players/ from `python tools/export_players.py`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AnimSet, Rig, PlayerAnimState, accumulatePose, localPoseParameter, cycleDistance } from '../web/js/playeranim.js';

const dir = new URL('../web/models/players/', import.meta.url);
const load = name => {
  const bin = readFileSync(new URL(`${name}.bin`, dir));
  return new AnimSet(JSON.parse(readFileSync(new URL(`${name}.json`, dir), 'utf8')),
    bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
};

// the agent model's bones, from the glb's JSON chunk
function modelBones(name) {
  const buf = readFileSync(new URL(`${name}.glb`, dir));
  const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString());
  const extras = json.scenes[0].extras, byName = new Map(json.nodes.map(n => [n.name, n]));
  return extras.bones.map(b => ({ ...b, pos: byName.get(b.name).translation, quat: byName.get(b.name).rotation }));
}

const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const rotate = (q, v) => qmul(qmul(q, [...v, 0]), [-q[0], -q[1], -q[2], q[3]]).slice(0, 3);

// model-space bone positions (Source units, z up)
function world(rig, pose) {
  const out = [], rot = [];
  for (let i = 0; i < rig.n; i++) {
    const p = [...pose.p.subarray(3 * i, 3 * i + 3)], q = [...pose.q.subarray(4 * i, 4 * i + 4)], par = rig.parent[i];
    if (par < 0) { out.push(p); rot.push(q); continue; }
    const v = rotate(rot[par], p);
    out.push([out[par][0] + v[0], out[par][1] + v[1], out[par][2] + v[2]]);
    rot.push(qmul(rot[par], q));
  }
  return out;
}

const ct = load('animset_ct'), t = load('animset_t');
const gign = modelBones('ctm_gign'), phoenix = modelBones('tm_phoenix');
const rig = new Rig(ct, gign), rigT = new Rig(t, phoenix);
const bone = name => gign.findIndex(b => b.name === name);
const HEAD = bone('head_0'), FOOT_L = bone('ankle_L'), FOOT_R = bone('ankle_R'), HAND = bone('weapon_hand_R');
const setting = (set, s, name) => s.params[set.paramIndex.get(name)];

{ // the data: sequences the game needs are there
  for (const label of ['move_knife', 'move', 'move_c4', 'move_grenade', 'knife_aim', 'pistol_aim', 'c4_aim', 'grenade_aim',
    'jump', 'fall', 'land_light', 'land_heavy', 'ladder_climb', 'lean', 'knife_deploy', 'pistol_fire', 'grenade_fire',
    'knife_fire_front', 'additive_posebreaker', 'reposition', 'flinch_chest'])
    assert.ok(ct.seq(label) >= 0 && t.seq(label) >= 0, `sequence ${label}`);
  assert.equal(rig.map.filter(m => m < 0).length, 0, 'every animset bone is on the CT model');
  assert.equal(rigT.map.filter(m => m < 0).length, 0, 'every animset bone is on the T model');
}

{ // pose parameter mapping as Studio_LocalPoseParameter (pose keys of the move grid: forward at +-180)
  const P = new Float32Array(ct.poseparams.length), seq = ct.sequences[ct.seq('move_knife_r')];
  ct.setParam(P, 'move_yaw', -90);
  const [s0, i0] = localPoseParameter(ct, seq, 0, P);
  assert.ok(i0 === 1 && Math.abs(s0 - 1) < 1e-4 || i0 === 2 && s0 < 1e-4, `W cell ${i0} ${s0}`);
  assert.equal(ct.anims[seq.anims[0][2]].name, 'a_move_knife_runW');
  ct.setParam(P, 'move_yaw', 157.5);
  const [s, i] = localPoseParameter(ct, seq, 0, P);
  assert.ok(i === 7 && Math.abs(s - 0.5) < 1e-4, `${i} ${s}`);
}

{ // standing idle with the knife: the aim matrix holds the whole body
  const P = new Float32Array(ct.poseparams.length);
  for (const [n, v] of [['aim_blend_stand_idle', 1], ['body_pitch', 0], ['body_yaw', 0]]) ct.setParam(P, n, v);
  const pose = rig.bind();
  accumulatePose(rig, pose, ct.seq('knife_aim'), 0, P, 1);
  const w = world(rig, pose);
  assert.ok(w[HEAD][2] > 60 && w[HEAD][2] < 70, `head height ${w[HEAD][2]}`);
  assert.ok(w[FOOT_L][2] < 8 && w[FOOT_R][2] < 8, 'feet on the floor');
  assert.ok(w[HEAD][0] > 0, 'faces +x');
  ct.setParam(P, 'body_pitch', -80);
  const up = rig.bind();
  accumulatePose(rig, up, ct.seq('knife_aim'), 0, P, 1);
  assert.ok(world(rig, up)[HAND][2] > w[HAND][2] + 3, 'aiming up raises the hand');
}

const step = (state, seconds, input, dt = 1 / 60) => {
  for (let k = 0; k < Math.round(seconds / dt); k++) {
    if (input.v) input.o = input.o.map((x, i) => x + input.v[i] * dt);
    state.update(dt, input);
  }
};

{ // the state: idle, crouch, run, strafe, jump, land
  const s = new PlayerAnimState(ct, { random: () => 0.3 });
  const input = { o: [0, 0, 0], yaw: 0, pitch: 0, duck: 0, ground: true, item: 'knife' };
  step(s, 0.5, input);
  let w = world(rig, s.evaluate(rig));
  const stand = w[HEAD][2];
  assert.ok(stand > 60, `standing head ${stand}`);
  input.duck = 1;
  step(s, 0.3, input);
  w = world(rig, s.evaluate(rig));
  assert.ok(w[HEAD][2] < stand - 10, `crouched head ${w[HEAD][2]}`);
  input.duck = 0;
  input.v = [0, 0, -250];                // forward at run speed (yaw 0 faces -z)
  step(s, 0.5, input);
  assert.ok(s.moveWeight > 0.95, `move weight ${s.moveWeight}`);
  const fwd = setting(ct, s, 'move_yaw');
  assert.ok(fwd < 0.01 || fwd > 0.99, `forward runs the N animation (${fwd})`);
  const feet = [];
  for (let k = 0; k < 20; k++) {
    step(s, 0.05, input);
    const p = world(rig, s.evaluate(rig));
    feet.push(p[FOOT_L][0] - p[FOOT_R][0]);
  }
  assert.ok(Math.max(...feet) - Math.min(...feet) > 20, `the legs stride (${feet.map(Math.round)})`);
  const dist = cycleDistance(ct, s.moveSequence(), s.params);
  assert.ok(dist > 350 && dist < 450, `run cycle distance ${dist}`);
  input.v = [-250, 0, 0];                // to the left, still facing -z
  step(s, 0.5, input);
  const left = setting(ct, s, 'move_yaw');
  assert.ok(Math.abs(left - 0.25) < 0.03, `left strafe move_yaw setting ${left}`);
  input.v = [0, 0, 0];
  step(s, 0.3, input);
  input.ground = false; input.v = [0, 300, 0];
  step(s, 0.1, input);
  assert.equal(ct.sequences[s.air.seq].activity, 'ACT_CSGO_JUMP');
  input.v = [0, -400, 0];
  step(s, 0.6, input);
  input.ground = true; input.v = [0, 0, 0];
  step(s, 1 / 60, input);
  assert.equal(ct.sequences[s.land.seq].activity, 'ACT_CSGO_LAND_LIGHT');
  w = world(rig, s.evaluate(rig));
  assert.ok(w.every(p => p.every(Number.isFinite)), 'finite pose');
}

{ // body yaw: the feet stay while standing and turning a little, then follow
  const s = new PlayerAnimState(ct);
  const input = { o: [0, 0, 0], yaw: 0, pitch: 0, duck: 0, ground: true, item: 'knife' };
  step(s, 0.2, input);
  input.yaw = 40;
  step(s, 0.5, input);
  assert.ok(Math.abs(s.feetYaw) < 1, `feet planted (${s.feetYaw})`);
  input.yaw = 100;
  step(s, 0.2, input);
  assert.ok(Math.abs(s.feetYaw - 40) < 1, `feet turn past the body range (${s.feetYaw})`);
}

{ // items: the group's deploy and firing sequences
  const s = new PlayerAnimState(ct, { random: () => 0 });
  const input = { o: [0, 0, 0], yaw: 0, pitch: 0, duck: 0, ground: true, item: 'knife' };
  const label = () => (s.action.seq >= 0 ? ct.sequences[s.action.seq].label : null);
  step(s, 0.2, input);
  input.item = 'taser';
  step(s, 0.05, input);
  assert.equal(label(), 'pistol_deploy');
  s.event('fire');
  assert.equal(label(), 'pistol_fire');
  input.item = 'bumpmine';
  step(s, 0.05, input);
  assert.match(label(), /^grenade_deploy/);
  s.event('fire');
  assert.equal(label(), 'grenade_fire');
  input.item = 'knife';
  step(s, 0.05, input);
  s.event('fire');
  const a = label();
  s.event('fire');
  assert.deepEqual([a, label()].sort(), ['knife_fire_frontswing_a', 'knife_fire_frontswing_b'], 'swings take turns');
  s.event('fire', { alt: true });
  assert.equal(label(), 'knife_fire_front');
  input.item = 'healthshot';
  step(s, 0.05, input);
  assert.match(label(), /^c4_deploy/);
  step(s, 2, input);
  s.event('fire');
  assert.equal(s.action.seq, -1, 'no firing sequence for the c4 group');
  input.duck = 1; input.item = 'knife';
  step(s, 0.5, input);
  s.event('fire', { alt: true });
  assert.equal(label(), 'knife_fire_front_crouch');
}

{ // ladder: the body faces the ladder, climbing up plays the N column, the cycle goes with the climb
  const s = new PlayerAnimState(ct);
  const input = { o: [0, 0, 0], yaw: 0, pitch: 0, duck: 0, ground: true, item: 'knife', ladder: 90, v: [0, 200, 0] };
  step(s, 0.6, input);
  assert.ok(Math.abs(s.feetYaw - 90) < 1 && s.ladderWeight > 0.99 && s.moveWeight === 0);
  const up = s.params[ct.paramIndex.get('ladder_yaw')];
  assert.ok(up > 0.99 || up < 0.01, `climbing up: N (${up})`);
  assert.ok(s.params[ct.paramIndex.get('ladder_speed')] > 0.99);
  const c0 = s.ladderCycle;
  step(s, 0.1, input);
  assert.notEqual(s.ladderCycle, c0);
  assert.ok(world(rig, s.evaluate(rig)).every(p => p.every(Number.isFinite)));
  input.ladder = null; input.v = [0, 0, 0];
  step(s, 0.5, input);
  assert.ok(s.ladderWeight === 0);
}

{ // cost: ten running, aiming players
  const states = Array.from({ length: 10 }, (_, k) => new PlayerAnimState(k % 2 ? t : ct));
  const inputs = states.map((_, k) => ({ o: [k * 100, 0, 0], v: [0, 0, -250], yaw: k * 30, pitch: 10, duck: k % 3 ? 0 : 1,
    ground: true, item: ['knife', 'taser', 'bumpmine', 'healthshot'][k % 4] }));
  const pose = [rig.pose(), rigT.pose()];
  const frame = () => states.forEach((s, k) => {
    inputs[k].o = inputs[k].o.map((x, i) => x + inputs[k].v[i] / 60);
    s.update(1 / 60, inputs[k]);
    s.evaluate(k % 2 ? rigT : rig, pose[k % 2]);
  });
  for (let k = 0; k < 30; k++) frame();
  const t0 = performance.now();
  for (let k = 0; k < 120; k++) frame();
  const ms = (performance.now() - t0) / 120;
  console.log(`ten players: ${ms.toFixed(2)} ms a frame`);
  assert.ok(ms < 8, `ten players take ${ms} ms a frame`);
}

console.log('players test: ok');
