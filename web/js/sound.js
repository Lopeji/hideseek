// Recorded sounds from web/sounds: the CS set in sounds/cs (tools/copy_assets.py) and Kenney's RPG audio
// (CC0), with synthesised beeps and noise as the fallback when a file is missing.
// Positions are game units, Y up; yaw in degrees, 0 facing -Z.
// Call player() once per frame for each player, the local one included.

export const STEP_INTERVAL = 0.32;  // seconds between footsteps
export const STEP_SPEED = 140;      // u/s; slower than this is silent, as walking is in CS
export const HEAR_DIST = 1200;      // u; nothing is heard from further away

const cs = (...names) => names.map(n => `cs/${n}.wav`);
const kenney = (...names) => names.map(n => `${n}.ogg`);
const SURFACES = ['concrete', 'wood', 'woodpanel', 'grass', 'tile', 'metal', 'metalgrate', 'dirt', 'gravel', 'sand',
  'mud', 'snow', 'wade', 'chainlink', 'duct', 'foliage'];

const SAMPLES = {
  step: kenney('footstep00', 'footstep01', 'footstep02', 'footstep03', 'footstep04', 'footstep05', 'footstep06', 'footstep07'),
  land: kenney('footstep08', 'footstep09'),
  dooropen: kenney('doorOpen_1', 'doorOpen_2'), doorclose: kenney('doorClose_1', 'doorClose_2'), break: kenney('chop'),
  draw: cs('knife_deploy1'), slash: cs('knife_slash1', 'knife_slash2'), stab: cs('knife_stab'),
  knifehit: cs('knife_hit1'), knifewall: cs('knife_hitwall1'),
  zeusdraw: cs('taser_draw'), zeus: cs('taser_shoot'), zeushit: cs('taser_hit'),
  shotprepare: cs('healthshot_prepare_01'), shotthud: cs('healthshot_thud_01'), shotsuccess: cs('healthshot_success_01'),
  boost: cs('bumpmine_detonate'), mine: kenney('metalClick'),
  teleport: cs('teleport'), tag: cs('tag'), roundstart: cs('round_start'), roundend: cs('round_end'),
  rain: cs('crucial_surfacerain_light_loop'),
  ...Object.fromEntries(SURFACES.map(s => [`step:${s}`, cs(...Array.from({ length: s === 'wade' ? 8 : 6 }, (_, i) => `${s}${i + 1}`))])),
};
// used while the recording above is missing
const FALLBACK = {
  draw: kenney('drawKnife1', 'drawKnife2'), slash: kenney('knifeSlice', 'knifeSlice2'), stab: kenney('knifeSlice'),
  knifewall: kenney('chop'), zeusdraw: kenney('metalLatch'), shotprepare: kenney('beltHandle1'),
  teleport: kenney('creak1', 'creak2'),
};
const NEAR = 96, MIN_AIR = 0.2, TELEPORT = 192, STALE = 0.5;

// first match wins; the names are the map's material or texture names (tools/vbsp.py)
const SURFACE_RULES = [
  [/grate/, 'metalgrate'], [/chainlink|fence/, 'chainlink'], [/duct|vent(?!igo)/, 'duct'], [/grass|lawn/, 'grass'],
  [/foliage|bush|leaf/, 'foliage'], [/glass/, 'tile'], [/laminate|woodpanel/, 'woodpanel'], [/wood|plank|crate|flat/, 'wood'],
  [/tile|shingle/, 'tile'], [/metal|panel|steel|locker/, 'metal'], [/gravel/, 'gravel'], [/mud/, 'mud'], [/dirt|ground/, 'dirt'],
  [/sand(?!stone)/, 'sand'], [/snow/, 'snow'], [/water|wade/, 'wade'],
  [/concrete|plaster|stone|brick|cinder|wall/, 'concrete'], [/floor|door|^models\/|sofa|table|chair/, 'wood'],
];
export const surfaceOf = (name = '') => SURFACE_RULES.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? 'concrete';

// event name -> [frequency Hz, start s, length s], and the recording that replaces it
const TUNES = {
  countdown: [[880, 0, 0.09]],
  start: [[660, 0, 0.12], [990, 0.14, 0.25]],
  end: [[880, 0, 0.14], [660, 0.17, 0.14], [440, 0.34, 0.35]],
  tag: [[520, 0, 0.06], [1040, 0.07, 0.14]],
};
const RECORDED = { start: 'roundstart', end: 'roundend', tag: 'tag' };

export function createSound({ AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext } = {}) {
  let ctx = null, noise = null, master = null, volume = 1, ear = [0, 0, 0], yaw = 0, ambient = null;
  const players = new Map(), buffers = {};

  function load() {
    if (!globalThis.fetch || !globalThis.document) return;
    for (const file of new Set([...Object.values(SAMPLES), ...Object.values(FALLBACK)].flat())) {
      fetch(`sounds/${file}`).then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(file)))
        .then(data => ctx.decodeAudioData(data)).then(b => { buffers[file] = b; startAmbient(); }).catch(() => {});
    }
  }

  const output = () => master ?? ctx.destination;

  // one of the recordings for `name`, at pos (null: at the listener); false if none is loaded
  function play(name, pos = null, level = 1) {
    if (!ctx) return false;
    const have = [SAMPLES[name], FALLBACK[name]].map(list => (list ?? []).filter(f => buffers[f])).find(l => l.length);
    if (!have) return false;
    const { gain, pan } = pos ? spatial(pos) : { gain: 1, pan: 0 };
    if (!gain) return true;
    const source = ctx.createBufferSource();
    source.buffer = buffers[have[Math.floor(Math.random() * have.length)]];
    source.playbackRate.value = 0.96 + Math.random() * 0.08;
    const amp = ctx.createGain();
    amp.gain.value = level * gain;
    source.connect(amp);
    let tail = amp;
    if (ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = pan;
      amp.connect(panner);
      tail = panner;
    }
    tail.connect(output());
    source.start(ctx.currentTime);
    return true;
  }

  // one endless background sound; starts as soon as it is loaded
  function loop(name, level = 0.3) {
    if (ambient?.name === name) return;
    ambient?.source?.stop();
    ambient = { name, level, source: null };
    startAmbient();
  }

  function startAmbient() {
    if (!ctx || !ambient || ambient.source) return;
    const buffer = buffers[SAMPLES[ambient.name]?.[0]];
    if (!buffer) return;
    const source = ctx.createBufferSource(), amp = ctx.createGain();
    source.buffer = buffer;
    source.loop = true;
    amp.gain.value = ambient.level;
    source.connect(amp);
    amp.connect(output());
    source.start(ctx.currentTime);
    ambient.source = source;
  }

  function setVolume(v) {
    volume = v;
    if (master) master.gain.value = v;
  }

  // browsers only start audio from a user gesture
  function unlock() {
    if (!AudioContext) return;
    if (!ctx) {
      ctx = new AudioContext();
      master = ctx.createGain();
      master.gain.value = volume;
      master.connect(ctx.destination);
      load();
      noise = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.2), ctx.sampleRate);
      const data = noise.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') ctx.resume();
  }

  function listener(pos, degrees) { ear = [...pos]; yaw = degrees; }

  function spatial(pos) {
    const [x, y, z] = pos.map((v, i) => v - ear[i]);
    const d = Math.hypot(x, y, z), r = yaw * Math.PI / 180, flat = Math.hypot(x, z);
    const fade = Math.min(1, Math.max(0, (HEAR_DIST - d) / (HEAR_DIST - NEAR)));
    // own feet are about 64 u below the ear: keep them centred
    const pan = flat > 8 ? (x * Math.cos(r) - z * Math.sin(r)) / flat : 0;
    return { gain: fade * fade, pan };
  }

  function voice(source, level, pan, start, length, filter) {
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(level, start);
    amp.gain.exponentialRampToValueAtTime(0.001, start + length);
    let head = source;
    if (filter) { head.connect(filter); head = filter; }
    head.connect(amp);
    let tail = amp;
    if (ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = pan;
      amp.connect(panner);
      tail = panner;
    }
    tail.connect(output());
    source.start(start);
    source.stop(start + length);
  }

  // filtered noise burst: a footstep, or lower and longer for a landing
  function thud(pos, level, cutoff, length) {
    const { gain, pan } = spatial(pos);
    if (!gain) return;
    const source = ctx.createBufferSource(), filter = ctx.createBiquadFilter();
    source.buffer = noise;
    filter.type = 'lowpass';
    filter.frequency.value = cutoff * (0.85 + Math.random() * 0.3);
    voice(source, level * gain, pan, ctx.currentTime, length, filter);
  }

  // speed is horizontal u/s; quiet means walking or crouching. surface: a name from surfaceOf, or a
  // function giving one, only asked when a step is actually heard; without it the plain steps are used
  function player(id, pos, onGround, speed, quiet, surface) {
    if (!ctx) return;
    const now = ctx.currentTime;
    let p = players.get(id);
    if (!p || now - p.seen > STALE || Math.hypot(...pos.map((v, i) => v - p.pos[i])) > TELEPORT) {
      players.set(id, p = { onGround, air: 0, left: now, next: now + STEP_INTERVAL / 2 });
    }
    if (p.onGround && !onGround) p.left = now;
    const landed = !p.onGround && onGround && now - p.left >= MIN_AIR;
    Object.assign(p, { pos: [...pos], onGround, seen: now });
    const ground = level => surface !== undefined && play(`step:${typeof surface === 'function' ? surface() : surface}`, pos, level);
    if (landed) {
      if (!ground(1) && !play('land', pos, 0.9)) thud(pos, 0.9, 450, 0.18);
      p.next = now + STEP_INTERVAL;
    } else if (onGround && !quiet && speed >= STEP_SPEED && now >= p.next) {
      if (!ground(0.5) && !play('step', pos, 0.6)) thud(pos, 0.5, 900, 0.08);
      p.next = now + STEP_INTERVAL;
    }
  }

  // 'countdown' | 'start' | 'end' | 'tag'
  function event(type) {
    if (!ctx || play(RECORDED[type], null, 0.7)) return;
    for (const [frequency, at, length] of TUNES[type] ?? []) {
      const source = ctx.createOscillator();
      source.type = 'triangle';
      source.frequency.value = frequency;
      voice(source, 0.25, 0, ctx.currentTime + at, length);
    }
  }

  return { unlock, listener, player, event, play, loop, volume: setVolume };
}
