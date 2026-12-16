// First-person items as CS:GO draws them: the item's own viewmodel (web/models/v_*.glb, all of its sequences)
// with the team's gloves and sleeves bone-merged onto it (v_arms_ct / v_arms_t), placed at the eye with the view
// angles, drawn in a pass of its own with the viewmodel field of view, over a cleared depth buffer.
// The models come from tools/export_models.py; how each value here was found is in docs/reports/viewmodel.md.
//
//   const view = await createViewModel(THREE, GLTFLoader, { sound: name => sound.play(name) });
//   view.equip('knife', 'ct');        // 'knife' | 'taser' | 'healthshot' | 'bumpmine'; team 'ct' | 't'
//                                     // ('knife_ct' / 'knife_t' are accepted too)
//   view.play('slash', { hit, backstab });   // 'slash' | 'stab' | 'fire' | 'use' | 'inspect' -> an activity
//   view.activity('ACT_VM_IDLE');      // or any activity / view.sequence('lookat01') by name
//   view.render(renderer, aspect, dt, speed, onGround, { pitch, yaw });   // after the world
//   view.settings                       // the cvars below; change and they apply on the next frame
//   view.setLight({ ambient: [r,g,b], color: [r,g,b], dir: [x,y,z] })      // linear colours, camera space dir
//   view.onEvent = (name, options, sequence) => {}   // every animation event (sounds go to opts.sound)
//
// Camera space here is three.js's: x right, y up, looking down -z; the files put Source's viewmodel space
// (x forward, y left, z up, units) in that frame with their 'source' node, so the scene origin is the eye.

const UNIT = 0.0254;
const MODELS = { knife_ct: 'v_knife_ct', knife_t: 'v_knife_t', taser: 'v_taser', healthshot: 'v_healthshot', bumpmine: 'v_bumpmine' };
const ARMS = { ct: 'v_arms_ct', t: 'v_arms_t' };

// The owner's own settings (userdata config.cfg) are the defaults; CS:GO's shipped defaults are noted.
export const VIEWMODEL_DEFAULTS = {
  viewmodel_fov: 68,          // CS:GO default 54 (range 54..68); horizontal degrees at 4:3, like fov
  viewmodel_offset_x: 2.5,    // default 0; units to the right
  viewmodel_offset_y: 0,      // default 0; units forward
  viewmodel_offset_z: -1.5,   // default 0; units up
  cl_righthand: 1,            // default 1
  cl_bobcycle: 0.98,          // default 0.98
  cl_bobup: 0.5,              // default 0.5
  cl_bobamt_vert: 0.14,       // default 0.25 (cfg/default.cfg sets 0.14)
  cl_bobamt_lat: 0.1,         // default 0.4 (cfg/default.cfg sets 0.33)
  cl_bob_lower_amt: 21,       // default 21
  viewmodel_recoil: 1,        // default 1 (no recoil on these items)
};

// Source's view model lag (C_BaseViewModel::CalcViewModelLag, g_fMaxViewModelLag 1.5)
const LAG_SPEED = 5, LAG_MAX = 1.5;
// Source lights models with the map's env_cubemap; a neutral room stands in for it (metal is black without one)
const ENV_INTENSITY = 0.6;

export async function createViewModel(THREE, GLTFLoader, opts = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(54, 4 / 3, 1 * UNIT, 400 * UNIT);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x6b6359, 1.2);
  const key = new THREE.DirectionalLight(0xffffff, 1.8);
  key.position.set(-0.4, 1, 0.5);
  scene.add(hemi, key, key.target);
  const rig = new THREE.Group();            // the viewmodel entity: origin and angles
  scene.add(rig);

  const settings = { ...VIEWMODEL_DEFAULTS, ...(opts.settings ?? {}) };
  const loader = new GLTFLoader();
  const url = name => new URL(`../models/${name}.glb`, import.meta.url).href;
  const load = async name => {
    try { return await loader.loadAsync(url(name)); } catch (e) { console.warn(`viewmodel ${name}: ${e.message}`); return null; }
  };

  const items = new Map(), arms = new Map();
  await Promise.all([
    ...Object.entries(MODELS).map(async ([id, file]) => {
      const gltf = await load(file);
      if (gltf) items.set(id, makeItem(gltf));
    }),
    ...Object.entries(ARMS).map(async ([team, file]) => {
      const gltf = await load(file);
      if (gltf) arms.set(team, makeArms(gltf));
    }),
  ]);

  function prepare(root) {
    root.traverse(o => {
      if (o.isMesh) {
        o.frustumCulled = false;
        const m = o.material;
        if (m?.isMeshStandardMaterial) m.envMapIntensity = ENV_INTENSITY;
      }
    });
    root.visible = false;
    rig.add(root);
  }

  function makeItem(gltf) {
    const root = gltf.scene;
    prepare(root);
    const extras = root.userData ?? {};
    const mixer = new THREE.AnimationMixer(root);
    const seqs = new Map();
    for (const clip of gltf.animations) {
      const info = gltf.parser.json.animations.find(a => a.name === clip.name)?.extras ?? {};
      seqs.set(clip.name, { name: clip.name, clip, info, action: mixer.clipAction(clip) });
    }
    const bones = new Map();
    root.traverse(o => { if (o.isBone || (o.name && !o.isMesh)) bones.set(o.name, o); });
    return { root, mixer, seqs, bones, activities: extras.activities ?? {} };
  }

  function makeArms(gltf) {
    const root = gltf.scene;
    prepare(root);
    const list = [];
    root.traverse(o => { if (o.isBone) list.push(o); });     // parents come before their children
    return { root, bones: list, merged: [] };
  }

  // ---------------------------------------------------------------- sequences
  let item = null, team = 'ct', armsNow = null;
  let current = null, started = 0, clock = 0, lastCycle = 0;

  function pickWeighted(list) {
    const weighted = list.filter(s => (s.info.actweight ?? 1) > 0);
    const pool = weighted.length ? weighted : list;
    let total = 0;
    for (const s of pool) total += Math.max(1, s.info.actweight ?? 1);
    let r = Math.random() * total;
    for (const s of pool) if ((r -= Math.max(1, s.info.actweight ?? 1)) <= 0) return s;
    return pool[pool.length - 1];
  }

  // SelectWeightedSequence: a random sequence of the activity, by weight
  function activity(act) {
    if (!item) return false;
    const names = item.activities[act] ?? [];
    const list = names.map(n => item.seqs.get(n)).filter(Boolean);
    if (!list.length) return false;
    start(pickWeighted(list));
    return true;
  }

  function sequence(name) {
    const s = item?.seqs.get(name);
    if (!s) return false;
    start(s);
    return true;
  }

  // A new sequence fades the old one out over the old one's fadeout time, unless the new one snaps
  // (STUDIO_SNAP; CSequenceTransitioner).
  function start(s) {
    const old = current;
    const action = s.action;
    action.reset();
    action.setLoop(s.info.looping ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    action.clampWhenFinished = true;
    action.enabled = true;
    action.setEffectiveTimeScale(1);
    action.setEffectiveWeight(1);
    action.play();
    if (old && old !== s) {
      const fade = s.info.snap ? 0 : (old.info.fadeout ?? 0.2);
      if (fade > 0) old.action.fadeOut(fade);
      else old.action.stop();
      if (fade > 0) action.fadeIn(Math.min(fade, s.info.fadein ?? fade));
    }
    current = s;
    started = clock;
    lastCycle = -1;
    fireEvents(0, 0, true);
  }

  function fireEvents(from, to, inclusive) {
    for (const e of current?.info.events ?? []) {
      if ((inclusive ? e.cycle >= from : e.cycle > from) && e.cycle <= to) {
        if (e.name === 'CL_EVENT_SOUND' || e.name === 'AE_CL_PLAYSOUND') opts.sound?.(e.options);
        api.onEvent?.(e.name, e.options, current.name);
      }
    }
  }

  // the item code's actions -> CS:GO activities (weapon_knife.cpp, weapon_taser, healthshot, bump mine)
  function play(action, info = {}) {
    if (!item) return false;
    if (action === 'inspect') {
      // +lookatweapon: the server looks the sequence up by name; only from idle
      const idle = !current || (current.info.activity === 'ACT_VM_IDLE') || done();
      return idle ? sequence('lookat01') : false;
    }
    const knife = { slash: info.backstab ? 'ACT_VM_SWINGHIT' : info.hit ? 'ACT_VM_HITCENTER' : 'ACT_VM_MISSCENTER',
      stab: info.backstab ? 'ACT_VM_SWINGHARD' : info.hit ? 'ACT_VM_HITCENTER2' : 'ACT_VM_MISSCENTER2' };
    const act = knife[action] && item.activities.ACT_VM_MISSCENTER ? knife[action]
      : { fire: 'ACT_VM_PRIMARYATTACK', use: 'ACT_VM_PRIMARYATTACK', draw: 'ACT_VM_DRAW', idle: 'ACT_VM_IDLE' }[action]
        ?? (action === 'slash' || action === 'stab' ? 'ACT_VM_PRIMARYATTACK' : action);
    return activity(act);
  }

  const cycleOf = s => {
    const d = s.info.duration || s.clip.duration;
    return d > 0 ? (clock - started) / d : 1;
  };
  const done = () => !current || (!current.info.looping && cycleOf(current) >= 1);

  function equip(id, side) {
    if (id === 'knife_ct' || id === 'knife_t') { side = id.slice(6); id = 'knife'; }
    if (side) team = side;
    const key = id === 'knife' ? `knife_${team}` : id;
    const next = items.get(key);
    if (!next) return false;
    if (next !== item) {
      if (item) { item.mixer.stopAllAction(); item.root.visible = false; }
      item = next;
      item.root.visible = true;
      current = null;
      activity('ACT_VM_DRAW') || activity('ACT_VM_IDLE');
    }
    setTeam(team);
    return true;
  }

  function setTeam(side) {
    team = side;
    const next = arms.get(team) ?? null;
    if (armsNow && armsNow !== next) armsNow.root.visible = false;
    armsNow = next;
    if (!armsNow || !item) return;
    armsNow.root.visible = true;
    // Source bone merge: an arm bone named like a bone of the item takes that bone's world matrix
    armsNow.merged = armsNow.bones.map(b => item.bones.get(b.name) ?? null);
    armsNow.bones.forEach((b, i) => { b.matrixWorldAutoUpdate = !armsNow.merged[i]; });
  }

  // ---------------------------------------------------------------- placement
  const lag = { facing: null };
  let bobtime = 0, lastspeed = 0, lower = 0;
  const vertical = { v: 0 }, lateral = { v: 0 };

  // CWeaponCSBase::CalcViewmodelBob (constants from client.dll: 640 u/s speed change limit, clamp 320,
  // 0.00625 on the ground and 0.00125 in the air times cl_bobamt_vert / cl_bobamt_lat)
  function calcBob(dt, speed, onGround) {
    const cycleLen = settings.cl_bobcycle, up = settings.cl_bobup;
    if (dt <= 0 || cycleLen <= 0 || up <= 0 || up >= 1) return;
    const delta = Math.max(0, dt * 640);
    speed = Math.min(Math.max(speed, lastspeed - delta), lastspeed + delta);
    speed = Math.min(Math.max(speed, -320), 320);
    lastspeed = speed;
    bobtime += dt * (speed / 320);
    const wave = (period) => {
      let c = (bobtime - Math.trunc(bobtime / period) * period) / period;
      c = c < up ? Math.PI * c / up : Math.PI + Math.PI * (c - up) / (1 - up);
      return c;
    };
    const mult = onGround ? 0.00625 : 0.00125;
    let v = speed * mult * settings.cl_bobamt_vert;
    v = v * 0.3 + v * 0.7 * Math.sin(wave(cycleLen));
    vertical.v = Math.min(Math.max(v, -7), 4);
    let l = speed * mult * settings.cl_bobamt_lat;
    l = l * 0.3 + l * 0.7 * Math.sin(wave(cycleLen * 2));
    lateral.v = Math.min(Math.max(l, -7), 4);
    // the item lowers as the speed goes up: speed * cl_bob_lower_amt * 0.2 * 0.006 (client.dll), eased by speed/320
    const target = speed * settings.cl_bob_lower_amt * 0.2 * 0.006;
    lower += (target - lower) * Math.min(1, Math.abs(speed) * 0.003125 * dt * 60);
  }

  const tmpV = new THREE.Vector3(), tmpQ = new THREE.Quaternion(), tmpE = new THREE.Euler(0, 0, 0, 'YXZ');

  // origin (units) and angles (degrees, Source pitch/yaw/roll) relative to the eye
  function place(dt, speed, onGround, view) {
    let px = 0, py = 0, pz = 0;            // right, up, back: three.js camera axes, in units
    let pitch = 0, yaw = 0, roll = 0;      // added to the view angles (Source: pitch down +, yaw left +)
    calcBob(dt, speed, onGround);
    // AddViewmodelBob (multipliers from client.dll: 0.4 forward, 0.1 up, roll 0.5, pitch 0.4, yaw 0.3, right 0.2)
    pz -= vertical.v * 0.4;
    py += vertical.v * 0.1;
    roll += vertical.v * 0.5;
    pitch -= vertical.v * 0.4;
    yaw -= lateral.v * 0.3;
    px += lateral.v * 0.2;
    // How client.dll applies it was not decoded; as units it drops the item ~6 u at a run, far more than the game
    // does, so it is taken as degrees of pitch (about 2 u at the hand). See docs/reports/viewmodel.md.
    pitch += lower;
    // CalcViewModelLag: the item trails the view direction, and shifts with the pitch
    const vp = (view?.pitch ?? 0), vy = (view?.yaw ?? 0);
    const fwd = dirOf(vp, vy);
    if (!lag.facing) lag.facing = fwd.clone();
    if (dt > 0) {
      const diff = fwd.clone().sub(lag.facing);
      let k = LAG_SPEED;
      const len = diff.length();
      if (len > LAG_MAX) k *= len / LAG_MAX;
      lag.facing.addScaledVector(diff, Math.min(1, k * dt)).normalize();
      // origin -= 5 * difference, expressed in camera axes
      const local = diff.multiplyScalar(-5).applyQuaternion(viewQuat(vp, vy).invert());
      px += local.x; py += local.y; pz += local.z;
    }
    // pitch: Source's pitch is + looking down; three's view.pitch (game.js) is + looking up
    const p = -vp;
    pz += p * 0.035;                 // -pitch * 0.035 along forward (forward is -z)
    px -= p * 0.03;
    py -= p * 0.02;
    // viewmodel_offset_x/y/z along the viewmodel's right / forward / up
    px += settings.viewmodel_offset_x;
    pz -= settings.viewmodel_offset_y;
    py += settings.viewmodel_offset_z;
    rig.position.set(px * UNIT, py * UNIT, pz * UNIT);
    tmpE.set(-pitch * Math.PI / 180, yaw * Math.PI / 180, -roll * Math.PI / 180, 'YXZ');
    rig.quaternion.setFromEuler(tmpE);
    rig.scale.set(settings.cl_righthand ? 1 : -1, 1, 1);     // left-handed: mirrored like Source's flip
  }

  function viewQuat(pitchDeg, yawDeg) {
    tmpE.set(pitchDeg * Math.PI / 180, yawDeg * Math.PI / 180, 0, 'YXZ');
    return tmpQ.clone().setFromEuler(tmpE);
  }
  function dirOf(pitchDeg, yawDeg) {
    return tmpV.set(0, 0, -1).clone().applyQuaternion(viewQuat(pitchDeg, yawDeg));
  }

  // viewmodel_fov is horizontal across a 4:3 screen (ScaleFOVByWidthRatio), so its vertical angle does not
  // depend on the window: 2 atan(tan(fov / 2) * 3 / 4)
  function verticalFov() {
    return 2 * Math.atan(Math.tan(settings.viewmodel_fov * Math.PI / 360) * 0.75) * 180 / Math.PI;
  }

  function setLight({ ambient, color, dir } = {}) {
    if (ambient) { hemi.color.setRGB(...ambient); hemi.groundColor.setRGB(...ambient.map(c => c * 0.55)); hemi.intensity = 1; }
    if (color) { key.color.setRGB(...color); key.intensity = 1; }
    if (dir) key.position.set(-dir[0], -dir[1], -dir[2]);
  }

  function update(dt) {
    if (!item) return;
    clock += dt;
    item.mixer.update(dt);
    if (current) {
      const cyc = cycleOf(current);
      if (current.info.looping) {
        const c = cyc % 1, prev = lastCycle < 0 ? -1 : lastCycle % 1;
        if (prev >= 0 && c < prev) fireEvents(prev, 1, false), fireEvents(-1, c, false);
        else if (prev >= 0) fireEvents(prev, c, false);
      } else if (lastCycle >= 0) fireEvents(lastCycle, Math.min(cyc, 1), false);
      lastCycle = cyc;
      // WeaponIdle: once a sequence has run its length, the next idle (weighted, picked again each time)
      if (!current.info.looping && cyc >= 1 && current.info.frames > 2) activity('ACT_VM_IDLE');
    }
  }

  let env = null;
  function environment(renderer) {
    if (env) return;
    env = 'pending';
    import('three/addons/environments/RoomEnvironment.js').then(({ RoomEnvironment }) => {
      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      pmrem.dispose();
    }).catch(e => console.warn('viewmodel environment', e.message));
  }

  function render(renderer, aspect, dt, speed = 0, onGround = true, view = null) {
    if (!item) return;
    environment(renderer);
    update(dt);
    place(dt, speed, onGround, view);
    camera.fov = verticalFov();
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    scene.updateMatrixWorld(true);
    if (armsNow) {
      armsNow.bones.forEach((b, i) => { const m = armsNow.merged[i]; if (m) b.matrixWorld.copy(m.matrixWorld); });
      armsNow.root.updateMatrixWorld(true);      // the bones it does not merge follow their (merged) parents
    }
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.clearDepth();                       // drawn over the world: never inside a wall
    renderer.render(scene, camera);
    renderer.autoClear = auto;
  }

  const api = {
    equip, play, activity, sequence, setTeam, setLight, render, settings,
    onEvent: null,
    get current() { return current ? { name: current.name, activity: current.info.activity, cycle: cycleOf(current) } : null; },
    get busy() { return !!current && current.info.activity !== 'ACT_VM_IDLE' && !done(); },
    duration(name) { return item?.seqs.get(name)?.info.duration ?? 0; },
    verticalFov,
  };
  return api;
}
