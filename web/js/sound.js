// CS:GO's sounds, played the way its sound scripts say: web/data/sounds.json (tools/export_sounds.py) holds every
// entry the game uses (game_sounds*.txt, the valve_csgo_01 music kit) with its waves, volume and pitch ranges,
// soundlevel, channel, distance falloff from its operator stack and its mix group; the files are in web/sounds.
// Values and sources: docs/CSGO_AUDIT.md. Positions are game units, Y up; yaw in degrees, 0 facing -Z.
//
//   const sound = createSound();            // loads data/sounds.json itself (node: pass { data })
//   sound.unlock();                         // from a user gesture; browsers start audio only then
//   sound.listener(eye, yaw);               // every frame
//   sound.play('Weapon_Knife.Slash');       // the local player's own sound (2D)
//   sound.play('Weapon_Knife.Hit', { pos, entity: id });   // someone else's, at a spot
//   sound.player(id, feet, onGround, speed, quiet, surface, { team: 'ct', local: true });   // footsteps, every frame
//   sound.event('countdown' | 'start' | 'tenseconds' | 'won' | 'lost' | 'end' | 'tag');
//   sound.volume(0.4); sound.setConvar('snd_roundstart_volume', 1);

// the owner's CS:GO config.cfg: this game's defaults (the game's own are in docs/CSGO_AUDIT.md)
export const OWNER_CONVARS = {
  volume: 0.416153, snd_roundstart_volume: 0, snd_roundend_volume: 0, snd_tensecondwarning_volume: 0,
  snd_mvp_volume: 0, snd_deathcamera_volume: 0.3, snd_mapobjective_volume: 0, snd_menumusic_volume: 0.3,
};

// footsteps. Cadence: Source SDK CBasePlayer::SetStepSoundTime (300 ms running, +100 ms ducked, 350 on a ladder).
// speed: slower is silent (server.dll plays Player.Wade only from 135 u/s; the walk key and crouching are silent).
// land: sv_min_jump_landing_sound. jump: a takeoff this fast upwards plays a step (SDK: CheckJumpButton)
export const STEP = { run: 0.3, duck: 0.1, ladder: 0.35, speed: 135, land: 260, jump: 150 };

// soundlevel falloff of Source (SND_GetGainFromMult): snd_refdb 60 (engine.dll), snd_refdist 36
const REF_DB = 60, REF_DIST = 36, GAIN_MIN = 0.01, COMP_THRESH = 0.5;
export function levelGain(soundlevel, dist) {
  if (!soundlevel) return 1;   // SNDLVL_NONE: everywhere at full volume
  const mult = 10 ** (REF_DB / 20) / 10 ** (soundlevel / 20) / REF_DIST, rel = dist * mult;
  let g = rel > 0.1 ? 1 / rel : 10;
  if (g > COMP_THRESH) {   // soft limit towards 1, harder for quieter levels
    const p = soundlevel > 90 ? 2.5 + (soundlevel - 90) / 50 * (0.8 - 2.5) : 2.5;
    const y = -1 / (COMP_THRESH ** p * (COMP_THRESH - 1));
    g = 1 - 1 / (y * g ** p);
  }
  if (g < GAIN_MIN) g = Math.max(0, GAIN_MIN * (2 - rel * GAIN_MIN));
  return Math.min(1, g);
}

// calc_falloff_curve of the CS operator stacks: full volume to `min`, down by `atten` at `max`, silent beyond.
// The curve's exact shape is not in the game's data: `curve` blends a straight line with a quick-start one
export function curveGain(f, dist) {
  if (dist > f.max) return f.volumeMin ?? 0;
  const t = Math.min(1, Math.max(0, (dist - f.min) / (f.max - f.min)));
  const shaped = (1 - f.curve) * t + f.curve * (1 - (1 - t) ** 2);
  return Math.max(f.volumeMin ?? 0, 1 - f.atten * shaped);
}

export function falloff(entry, dist) {
  if (entry.falloff?.type === 'curve') return curveGain(entry.falloff, dist);
  return levelGain(entry.soundlevel, dist);
}

// a material's name in the map (e.g. 'WOOD/FLOOR02#2', 'materials/wood/floor02.vmt') -> the key in
// sounds.json materials ('wood/floor02'), which gives its $surfaceprop
export const surfaceOf = (name = '') => name.toLowerCase().replace(/\\/g, '/').replace(/#.*$/, '')
  .replace(/^materials\//, '').replace(/\.vmt$/, '');

// shorter names this game used before; they stay until every caller uses the script names
const LEGACY = {
  draw: 'Weapon_Knife.Deploy', slash: 'Weapon_Knife.Slash', stab: 'Weapon_Knife.Slash', knifehit: 'Weapon_Knife.Hit',
  knifewall: 'Weapon_Knife.HitWall', zeusdraw: 'Weapon_Taser.Draw', zeus: 'Weapon_Taser.Single',
  zeushit: 'Weapon_Taser.Hit', shotprepare: 'Healthshot.Prepare', shotthud: 'Healthshot.Thud',
  shotsuccess: 'Healthshot.Success', boost: 'Survival.BumpMineDetonate', mine: 'Survival.BumpMineThrow',
};
// channels where a new sound from the same entity stops the last one (Source's channel stealing)
const EXCLUSIVE = new Set(['CHAN_WEAPON', 'CHAN_VOICE', 'CHAN_ITEM', 'CHAN_BODY', 'CHAN_VOICE2']);
const KIT = 'valve_csgo_01';
const EVENTS = {
  countdown: () => `Music.StartRound_0${1 + Math.floor(Math.random() * 3)}.${KIT}`,
  start: () => `Music.StartAction_01.${KIT}`,
  tenseconds: () => `Music.TenSecCount.${KIT}`,
  won: () => `Music.WonRound.${KIT}`, end: () => `Music.WonRound.${KIT}`, lost: () => `Music.LostRound.${KIT}`,
  tag: () => 'UI.DeathNotice',
};
const STALE = 0.5, TELEPORT = 192;

export function createSound({
  AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext, data = null, base = '',
  fetchFile = path => fetch(`${base}${path}`).then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(path))),
} = {}) {
  let ctx = null, master = null, ear = [0, 0, 0], yaw = 0, lookup = null;
  const convars = { ...OWNER_CONVARS }, buffers = new Map(), pending = new Map(), voices = new Map(), loops = new Map();
  const players = new Map(), lastWave = new Map();

  function setData(d) {
    data = d;
    lookup = new Map(Object.keys(d.entries).map(k => [k.toLowerCase(), k]));
    for (const [k, v] of Object.entries(d.cvars ?? {})) if (!(k in convars)) convars[k] = v;
  }
  if (data) setData(data);
  const ready = data ? Promise.resolve() : (globalThis.fetch ? fetch(`${base}data/sounds.json`)
    .then(r => r.ok ? r.json() : Promise.reject(new Error('sounds.json'))).then(setData)
    .catch(e => console.warn('sound', e.message)) : Promise.resolve());

  const entryName = name => lookup?.get(String(LEGACY[name] ?? name).toLowerCase()) ?? null;
  // a script name, or an entry object as the map writes it ({name, waves, volume, soundlevel, pitch}):
  // -> [key, entry] in the shape of sounds.json, or null
  const range = (v, d) => Array.isArray(v) ? [v[0], v.at(-1)] : Number.isFinite(+v) && v !== null && v !== '' ? [+v, +v] : [d, d];
  function resolve(nameOrEntry) {
    if (nameOrEntry && typeof nameOrEntry === 'object') {
      const o = nameOrEntry, known = o.name && entryName(o.name);
      if (known && !o.waves?.length) return [known, data.entries[known]];
      const waves = (o.waves ?? []).map(w => String(w).replace(/\\/g, '/').replace(/^[*#@><^)(}$!?~&`]+/, '')
        .replace(/^sound\//, '').toLowerCase());
      return [o.name ?? waves.join(), {
        channel: o.channel ?? 'CHAN_AUTO', volume: range(o.volume, 1), pitch: range(o.pitch, 100),
        soundlevel: Number.isFinite(+o.soundlevel) ? +o.soundlevel : 75, waves, ...(o.falloff ? { falloff: o.falloff } : {}),
      }];
    }
    const n = data && entryName(nameOrEntry);
    return n ? [n, data.entries[n]] : null;
  }
  const entry = name => resolve(name)?.[1] ?? null;

  function load(file) {
    if (buffers.has(file) || pending.has(file) || !ctx) return pending.get(file);
    const p = Promise.resolve().then(() => fetchFile(`sounds/${file}`))
      .then(bytes => ctx.decodeAudioData(bytes)).then(b => { buffers.set(file, b); })
      .catch(() => { buffers.set(file, null); }).finally(() => pending.delete(file));
    pending.set(file, p);
    return p;
  }

  // everything but music up front, a few at a time; music when first asked for
  async function preload() {
    await ready;
    if (!data) return;
    const files = [...new Set(Object.values(data.entries).flatMap(e => e.waves))].filter(f => !f.startsWith('music/'));
    for (let i = 0; i < files.length; i += 8) await Promise.all(files.slice(i, i + 8).map(load));
  }

  function mixVolume(e, local) {
    if (e.mixgroup) return data.mixgroups[e.mixgroup] ?? 1;
    const groups = (e.mixgroups ?? []).filter(g => !g.local || local).map(g => data.mixgroups[g.group] ?? 1);
    return groups.length ? Math.min(...groups) : 1;
  }

  // gain and stereo position of a sound at pos (null: at the listener)
  function spatial(pos) {
    if (!pos) return { dist: 0, pan: 0 };
    const [x, y, z] = pos.map((v, i) => v - ear[i]);
    const dist = Math.hypot(x, y, z), flat = Math.hypot(x, z), r = yaw * Math.PI / 180;
    // calc_spatialize_speakers: centred within 23..24 units
    const pan = flat > 1 ? (x * Math.cos(r) - z * Math.sin(r)) / flat * Math.min(1, Math.max(0, dist - 23)) : 0;
    return { dist, pan };
  }

  const random = ([a, b]) => a + Math.random() * (b - a);
  function pickWave(name, waves) {
    if (waves.length < 2) return waves[0];
    let w;
    do w = waves[Math.floor(Math.random() * waves.length)]; while (w === lastWave.get(name));
    lastWave.set(name, w);
    return w;
  }

  // how loud `name` would be at pos for the listener, 0..1, before the master volume (for tests and HUD)
  function gainOf(name, { pos = null, local = !pos, volume = 1 } = {}) {
    const e = entry(name);
    if (!e) return 0;
    const cue = e.volumeConvar ? convars[e.volumeConvar] ?? 1 : 1;
    return e.volume[1] * volume * (e.gain ?? 1) * mixVolume(e, local) * cue * falloff(e, spatial(pos).dist);
  }

  // plays a sound script entry. opts: pos [x, y, z] (none: the local player's own, 2D), entity (who makes it,
  // for channel stealing), local (true: the local player's own sound, e.g. own footsteps at pos), volume (x),
  // loop. Also play(name, pos, volume) as before. Returns false if the entry or its files are not there (yet)
  function play(name, opts = {}, legacyVolume) {
    if (Array.isArray(opts) || opts === null) opts = { pos: opts, volume: legacyVolume ?? 1 };
    const [n, e] = (data && resolve(name)) ?? [];
    if (!ctx || !e || !e.waves.length) return false;
    const { pos = null, entity = pos ? 'world' : 'me', local = !pos, volume = 1, loop = false } = opts;
    const file = pickWave(n, e.waves);
    const buffer = buffers.get(file);
    if (buffer === undefined) { load(file); return false; }
    if (buffer === null) return false;
    const where = spatial(pos);
    const cue = e.volumeConvar ? convars[e.volumeConvar] ?? 1 : 1;
    const gain = random(e.volume) * volume * (e.gain ?? 1) * mixVolume(e, local) * cue * falloff(e, where.dist);
    if (!(gain > 0)) return true;
    const key = EXCLUSIVE.has(e.channel) ? `${entity}:${e.channel}` : null;
    if (key) { try { voices.get(key)?.stop(); } catch { /* already over */ } }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    source.playbackRate.value = random(e.pitch) / 100;
    const amp = ctx.createGain();
    amp.gain.value = Math.min(1, gain);
    source.connect(amp);
    let tail = amp;
    if (pos && ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = where.pan;
      amp.connect(panner);
      tail = panner;
    }
    tail.connect(master);
    source.start(ctx.currentTime);
    if (key) voices.set(key, source);
    if (loop) loops.set(n, source);
    return true;
  }

  // one endless sound (an entry name), or stop(name)
  function loop(name, opts = {}) {
    const n = entryName(name);
    if (!n || loops.has(n)) return;
    if (!play(n, { ...opts, loop: true })) {
      const e = data?.entries[n];
      if (e) Promise.all(e.waves.map(load)).then(() => { if (!loops.has(n)) play(n, { ...opts, loop: true }); });
    }
  }
  function stop(name) {
    const n = entryName(name);
    try { loops.get(n)?.stop(); } catch { /* over */ }
    loops.delete(n);
  }

  function applyVolume() { if (master) master.gain.value = convars.volume; }
  function setConvar(name, value) { convars[name] = value; applyVolume(); }

  function unlock() {
    if (!AudioContext) return;
    if (!ctx) {
      ctx = new AudioContext();
      master = ctx.createGain();
      applyVolume();
      master.connect(ctx.destination);
      preload();
    }
    if (ctx.state === 'suspended') ctx.resume?.();
  }

  function listener(pos, degrees) { ear = [...pos]; yaw = degrees; }

  // the step sound entry for a surface ($surfaceprop or material name), foot and team prefix (CT_, T_, Land_)
  function stepEntry(surface, foot, prefix) {
    const s = typeof surface === 'function' ? surface() : surface;
    const key = String(s ?? 'default').toLowerCase();
    const prop = data.surfaces[key] ? key : data.materials[surfaceOf(key)] ?? 'default';
    const step = data.surfaces[prop]?.[foot] ?? data.surfaces.default?.[foot] ?? 'Default.StepLeft';
    for (const name of [prefix + step, `${prefix}Default.${foot === 'stepleft' ? 'StepLeft' : 'StepRight'}`])
      if (entryName(name)) return name;
    return null;
  }

  // footsteps, jumps and landings of one player, from where its feet are each frame. speed: horizontal u/s;
  // quiet: walking (shift) or crouching. surface: $surfaceprop, material name, or a function giving one
  // (only asked when a step is heard). opts: team 'ct' | 't', local (the listener's own feet), ducked, ladder
  function player(id, pos, onGround, speed, quiet, surface, { team = 'ct', local = false, ducked = false, ladder = false } = {}) {
    if (!ctx || !data) return;
    const now = ctx.currentTime;
    let p = players.get(id);
    if (!p || now - p.seen > STALE || Math.hypot(...pos.map((v, i) => v - p.pos[i])) > TELEPORT) {
      players.set(id, p = { pos: [...pos], onGround, seen: now, next: now + STEP.run / 2, foot: 0, vy: 0, fall: 0 });
      return;
    }
    const dt = now - p.seen;
    if (dt > 0) p.vy = (pos[1] - p.pos[1]) / dt;
    if (!onGround) p.fall = Math.max(p.fall, -p.vy);
    const prefix = team === 't' ? 'T_' : 'CT_', where = local ? { pos, local: true, entity: id } : { pos, entity: id };
    const foot = () => (p.foot ^= 1) ? 'stepleft' : 'stepright';
    if (p.onGround && !onGround && p.vy > STEP.jump) {             // a jump
      const name = stepEntry(surface, foot(), prefix);
      if (name) play(name, where);
      play(`${prefix}Default.Suit`, where);
    } else if (!p.onGround && onGround) {                          // a landing
      if (p.fall >= STEP.land) {
        const name = stepEntry(surface, 'stepleft', 'Land_') ?? stepEntry(surface, 'stepleft', prefix);
        if (name) play(name, where);
        play(`${prefix}Default.SuitLand`, where);
        p.next = now + STEP.run;
      }
      p.fall = 0;
    } else if ((onGround || ladder) && !quiet && speed >= STEP.speed && now >= p.next) {
      const name = stepEntry(ladder ? 'ladder' : surface, foot(), prefix);
      if (name) play(name, where);
      play(`${prefix}Default.Suit`, where);
      p.next = now + (ladder ? STEP.ladder : STEP.run + (ducked ? STEP.duck : 0));
    }
    Object.assign(p, { pos: [...pos], onGround, seen: now });
  }

  function event(type) {
    const name = EVENTS[type]?.();
    if (!name || !ctx) return;
    if (!play(name)) { const e = entry(name); if (e) Promise.all(e.waves.map(load)).then(() => play(name)); }
  }

  return {
    unlock, listener, play, loop, stop, player, event, setConvar, gainOf, ready, preload,
    volume: v => setConvar('volume', v), get convars() { return convars; }, has: name => !!entry(name),
  };
}
