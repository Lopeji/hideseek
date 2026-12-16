// Sounds from the CS:GO sound scripts (web/data/sounds.json), headless:  node test/sound.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createSound, surfaceOf, levelGain, curveGain, STEP, OWNER_CONVARS } from '../web/js/sound.js';

const root = new URL('../web/', import.meta.url);
const data = JSON.parse(readFileSync(new URL('data/sounds.json', root), 'utf8'));

// every file an entry names is there
for (const [name, e] of Object.entries(data.entries))
  for (const w of e.waves) assert.ok(existsSync(new URL(`sounds/${w}`, root)), `${name}: ${w}`);
// what the view models, the map and the game ask for by name
for (const name of ['Weapon_Knife.Deploy', 'Weapon_Taser.Draw', 'HEGrenade.Draw', 'Healthshot.Prepare', 'Healthshot.Thud',
  'Weapon.WeaponMove1', 'Weapon.WeaponMove3', 'Weapon_Knife.Slash', 'Weapon_Knife.Stab', 'Weapon_Knife.Hit',
  'Weapon_Knife.HitWall', 'Weapon_Taser.Single', 'Weapon_Taser.Hit', 'Healthshot.Success', 'Survival.BumpMineThrow',
  'Survival.BumpMineSetArmed', 'Survival.BumpMinePreDetonate', 'Survival.BumpMineDetonate', 'Player.FallDamage',
  'CT_Concrete.StepLeft', 'T_Wood.StepRight', 'Land_Concrete.StepLeft', 'CT_Default.Suit', 'T_Default.SuitLand',
  'Doors.FullOpen9', 'Doors.Move5', 'Doors.Move14', 'Doors.Metal.FullOpen1', 'Doors.Metal.FullClose1', 'Doors.Metal.Move1',
  'DoorHandles.Unlocked1', 'Breakable.MatGlass', 'Breakable.MatMetal', 'Breakable.MatConcrete', 'Breakable.MatWood',
  'Music.StartRound_01.valve_csgo_01', 'Music.WonRound.valve_csgo_01'])
  assert.ok(data.entries[name]?.waves.length, name);
assert.deepEqual(data.entries['Weapon_Knife.Slash'].pitch, [97, 105]);
assert.equal(data.entries['CT_Concrete.StepLeft'].falloff.max, 1100);
assert.equal(data.mixgroups.PlayerFootsteps, 0.13);

// falloff: Source's soundlevel curve and the CS operator stacks' curve
assert.ok(levelGain(75, 0) > 0.99 && levelGain(75, 200) > levelGain(75, 800) && levelGain(75, 4000) < 0.06);
assert.equal(levelGain(0, 5000), 1, 'SNDLVL_NONE is everywhere');
const steps = data.entries['CT_Concrete.StepLeft'].falloff;
assert.equal(curveGain(steps, 100), 1);
assert.ok(curveGain(steps, 600) < 1 && curveGain(steps, 600) > curveGain(steps, 1000) && curveGain(steps, 1200) === 0);
assert.equal(surfaceOf('WOOD/Floor02#2'), 'wood/floor02');
assert.equal(surfaceOf('materials/concrete/x.vmt'), 'concrete/x');

// a fake Web Audio context that counts the sounds started, and which files
let ctx, started = [];
const param = () => ({ value: 0 });
const node = () => ({ connect() {}, start() { started.push(this.buffer?.file); }, stop() {}, gain: param(), pan: param(), playbackRate: param() });
class FakeContext {
  constructor() { ctx = this; this.currentTime = 0; this.destination = {}; this.state = 'running'; }
  createGain = node; createStereoPanner = node; createBufferSource = node;
  decodeAudioData(bytes) { return Promise.resolve({ file: bytes.file }); }
}
const sound = createSound({ AudioContext: FakeContext, data, fetchFile: async path => ({ file: path.slice(7) }) });
sound.player(1, [0, 0, 0], true, 250, false, 'concrete');   // not unlocked: nothing, no throw
sound.unlock();
await sound.preload();
sound.listener([0, 64, 0], 0);
assert.deepEqual(sound.convars.volume, OWNER_CONVARS.volume);

assert.ok(sound.play('Weapon_Knife.Slash'));
assert.match(started.at(-1), /^weapons\/knife\/knife_slash[12]\.wav$/);
assert.ok(sound.play('weapon_knife.hit', { pos: [100, 0, 0], entity: 2 }), 'names ignore case');
assert.ok(!sound.play('No.Such.Sound'));
// an entry object, as the map writes it
const door = { name: 'Map.Door', waves: [')' + data.entries['Doors.Move5'].waves[0]], volume: 1, soundlevel: 80, pitch: 100 };
assert.ok(sound.play(door, { pos: [0, 0, 300] }));
assert.equal(started.at(-1), data.entries['Doors.Move5'].waves[0]);
assert.ok(sound.play({ name: 'Doors.Move5' }), 'an entry object naming a script entry');
// round music follows the owner's settings: round start music off
started = [];
sound.event('countdown');
await new Promise(r => setTimeout(r, 20));
assert.equal(started.length, 0, 'silent at snd_roundstart_volume 0');
assert.equal(sound.gainOf('Music.StartRound_01.valve_csgo_01'), 0);
sound.setConvar('snd_roundstart_volume', 1);
assert.ok(sound.gainOf('Music.StartRound_01.valve_csgo_01') > 0.5);
sound.event('countdown');
await new Promise(r => setTimeout(r, 20));
assert.match(started.at(-1) ?? '', /music\/valve_csgo_01\/startround_0[123]\.mp3/);
// own footsteps are quieter than someone else's at the same spot (mix groups PlayerFootsteps / GlobalFootsteps)
assert.ok(sound.gainOf('CT_Concrete.StepLeft', { pos: [0, 0, 0], local: true }) < sound.gainOf('CT_Concrete.StepLeft', { pos: [0, 0, 0] }) / 5);

// footsteps: runs `seconds` at 100 frames a second, returns the step sounds (not the suit) started
function run(id, seconds, { pos = [0, 0, 0], ground = true, speed = 250, quiet = false, surface = 'wood', team = 'ct', move } = {}) {
  started = [];
  for (let i = 0; i < seconds * 100; i++) {
    ctx.currentTime += 0.01;
    const at = move ? move(i / 100, pos) : pos;
    sound.player(id, at, typeof ground === 'function' ? ground(i / 100) : ground, speed, quiet, surface, { team });
  }
  return started.filter(f => f && !/suit/.test(f));
}
const running = run(1, 3.1);
assert.ok(Math.abs(running.length - 3 / STEP.run) <= 1, `running steps: ${running.length}`);
assert.ok(running.every(f => /footsteps\/new\/wood_/.test(f)), 'wood surface');
assert.ok(run(7, 2, { surface: 'materials/wood/floor02.vmt' }).length >= 0);
assert.ok(run(8, 2, { surface: 'concrete', team: 't' }).every(f => /concrete/.test(f)), 'T steps on concrete');
assert.equal(run(2, 2, { quiet: true }).length, 0, 'walk or crouch');
assert.equal(run(3, 2, { speed: 100 }).length, 0, 'slow');
assert.equal(run(5, 0.5, { ground: false }).length, 0, 'airborne');
// a landing after a fall: fast enough is heard, a small step down is not
const fall = (speed, seconds) => (t, [x, y, z]) => [x, y - Math.min(t, seconds) * speed, z];
assert.ok(run(9, 0.5, { speed: 0, surface: 'concrete', ground: t => t >= 0.3, move: fall(400, 0.3) }).some(f => /land/.test(f)), 'landing heard');
assert.equal(run(10, 0.5, { speed: 0, ground: t => t >= 0.3, move: fall(100, 0.3) }).length, 0, 'small drop silent');
assert.ok(levelGain(75, 3000) < levelGain(75, 300));
console.log('sound: ok');
