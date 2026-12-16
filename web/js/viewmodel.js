// First-person weapon drawn over the world (web/models/*.glb; tools/export_models.py).
//
//   const view = await createViewModel(THREE, GLTFLoader);
//   view.equip('knife_ct');   // 'knife_ct' | 'knife_t' | 'taser' | 'healthshot' | 'bumpmine'
//   view.play('slash');       // 'draw' | 'slash' | 'stab' | 'inspect' | 'fire' | 'use'; false while busy
//   view.render(renderer, camera.aspect, dt, speed, onGround);      // after drawing the world
//
// The models are in view space (metres, eye at the origin, looking down -Z). The taser and the
// healthshot play the clips from their files; the knives and the mine have none, so their
// movements are keyframed here, turning about the grip (the model's `pivot`).

const FOV = 50;       // vertical, fixed: the world's field of view does not stretch the weapon

// keys: [at 0..1, x, y, z, rx, ry, rz] added to the rest pose (metres, radians; rz > 0 rolls left)
const KNIFE = {
  draw: { length: 0.55, keys: [[0, 0.04, -0.22, 0.05, -0.9, 0, -1.1], [0.6, 0, 0.012, -0.01, 0.08, 0, 0.1], [1, 0, 0, 0, 0, 0, 0]] },
  slash: { length: 0.42, keys: [[0, 0, 0, 0, 0, 0, 0], [0.16, 0.06, 0.05, 0, -0.15, -0.35, -0.55],
    [0.42, -0.2, -0.02, -0.07, -0.55, 0.6, 1.25], [0.62, -0.19, -0.07, -0.04, -0.6, 0.55, 1.35], [1, 0, 0, 0, 0, 0, 0]] },
  stab: { length: 0.7, keys: [[0, 0, 0, 0, 0, 0, 0], [0.24, 0.05, -0.02, 0.07, -0.25, -0.2, -0.2],
    [0.42, -0.09, 0.01, -0.17, -0.7, 0.2, 0.15], [0.58, -0.09, 0.01, -0.16, -0.66, 0.2, 0.15], [1, 0, 0, 0, 0, 0, 0]] },
  inspect: { length: 2.6, keys: [[0, 0, 0, 0, 0, 0, 0], [0.2, -0.085, 0.045, 0.01, -0.25, 0.9, 0.45],
    [0.45, -0.085, 0.05, 0.01, -0.3, 1.05, 0.5], [0.65, -0.08, 0.045, 0, 0.1, -1.1, 0.25],
    [0.82, -0.08, 0.045, 0, 0.1, -1.2, 0.2], [1, 0, 0, 0, 0, 0, 0]] },
};
const MINE = {
  draw: { length: 0.55, keys: [[0, 0, -0.2, 0.03, -0.7, 0, 0], [0.65, 0, 0.012, 0, 0.06, 0, 0], [1, 0, 0, 0, 0, 0, 0]] },
  use: { length: 0.8, keys: [[0, 0, 0, 0, 0, 0, 0], [0.22, 0.01, 0.03, 0.05, 0.3, 0, 0], [0.45, -0.07, -0.1, -0.12, -0.7, 0, 0],
    [0.62, -0.06, -0.3, -0.05, -0.8, 0, 0], [0.8, 0, -0.25, 0, -0.4, 0, 0], [1, 0, 0, 0, 0, 0, 0]] },
  inspect: { length: 2.4, keys: [[0, 0, 0, 0, 0, 0, 0], [0.25, -0.08, 0.04, 0.02, 0.55, 0.5, 0], [0.7, -0.08, 0.04, 0.02, 0.45, -0.7, 0],
    [1, 0, 0, 0, 0, 0, 0]] },
};
// action -> clip in the file, or keyframes. `raise` adds a small lift to a clip.
const WEAPONS = {
  knife_ct: KNIFE,
  knife_t: KNIFE,
  bumpmine: MINE,
  taser: {
    at: [0.035, -0.004, 0],     // a little to the right, as the game holds it
    draw: { clip: 'draw' }, fire: { clip: 'shoot1', kick: true },
    inspect: { length: 2.4, keys: [[0, 0, 0, 0, 0, 0, 0], [0.25, -0.05, 0.02, 0.02, 0.1, 0.55, 0.35], [0.7, -0.05, 0.02, 0.02, 0.1, -0.35, -0.2],
      [1, 0, 0, 0, 0, 0, 0]] },
  },
  healthshot: {
    draw: { clip: 'draw' }, use: { clip: 'inject' },
    inspect: { length: 2.4, keys: [[0, 0, 0, 0, 0, 0, 0], [0.25, -0.04, 0.02, 0.01, 0.1, 0.45, 0.3], [0.7, -0.04, 0.02, 0.01, 0.1, -0.3, -0.15],
      [1, 0, 0, 0, 0, 0, 0]] },
  },
};
// the taser's recoil, added to its own (slight) shoot clip
const KICK = [[0, 0, 0, 0, 0, 0, 0], [0.18, 0.004, 0.008, 0.035, 0.16, 0, 0.03], [1, 0, 0, 0, 0, 0, 0]];

function sample(keys, k) {
  let i = 0;
  while (i < keys.length - 2 && keys[i + 1][0] <= k) i++;
  const a = keys[i], b = keys[i + 1];
  const u = Math.min(1, Math.max(0, (k - a[0]) / (b[0] - a[0]))), s = u * u * (3 - 2 * u);
  return [1, 2, 3, 4, 5, 6].map(j => a[j] + (b[j] - a[j]) * s);
}

export async function createViewModel(THREE, GLTFLoader) {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 10);
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.4), fill = new THREE.DirectionalLight(0xbcd2ff, 1.1);
  sun.position.set(-1, 2, 1.5);
  fill.position.set(1.5, 0.3, -0.4);
  scene.add(new THREE.HemisphereLight(0xdbe8ff, 0x58503f, 1.7), sun, fill);

  const loader = new GLTFLoader(), weapons = new Map();
  await Promise.all(Object.keys(WEAPONS).map(async id => {
    let gltf;
    try {
      gltf = await loader.loadAsync(new URL(`../models/${id}.glb`, import.meta.url).href);
    } catch (error) {
      console.warn(`viewmodel ${id}: ${error.message}`);
      return;
    }
    gltf.scene.traverse(o => { if (o.isMesh) o.frustumCulled = false; });
    // hold (bob) > turn (at the grip) > model moved back by the grip
    const pivot = new THREE.Vector3().fromArray(gltf.scene.userData.pivot ?? [0.11, -0.11, -0.3]);
    const hold = new THREE.Group(), turn = new THREE.Group();
    turn.position.copy(pivot);
    gltf.scene.position.copy(pivot).negate();
    turn.add(gltf.scene);
    hold.add(turn);
    hold.visible = false;
    scene.add(hold);
    const mixer = new THREE.AnimationMixer(gltf.scene);
    const clips = new Map(gltf.animations.map(clip => [clip.name, mixer.clipAction(clip)]));
    for (const [name, action] of clips) {
      if (name === 'idle') continue;
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
    }
    weapons.set(id, { hold, turn, pivot, mixer, clips, moves: WEAPONS[id] });
  }));

  let current = null, action = null, length = 0, t = 0, bob = 0, stride = 0, drop = 0;
  let playing = null;       // the one-off clip under way, or held on its last frame

  function idle(fade) {
    const rest = current.clips.get('idle');
    if (rest) {
      rest.reset().play();
      if (playing && fade) playing.crossFadeTo(rest, fade, false);
    }
    playing = null;
  }

  function start(name) {
    const move = current?.moves[name];
    if (!move) return false;
    action = name;
    t = 0;
    current.mixer.stopAllAction();
    playing = null;
    if (move.clip && current.clips.has(move.clip)) {
      playing = current.clips.get(move.clip);
      length = playing.getClip().duration;
      playing.reset().play();
    } else {
      length = move.length ?? 0.5;
      idle(0);
    }
    current.mixer.update(0);
    return true;
  }

  function equip(id) {
    const next = weapons.get(id);
    if (!next || next === current) return !!next;
    if (current) {
      current.mixer.stopAllAction();
      current.hold.visible = false;
    }
    current = next;
    current.hold.visible = true;
    start('draw');
    return true;
  }

  // false while the last action is still going (an inspect can always be broken off)
  function play(name) {
    if (!current?.moves[name]) return false;
    if (action && action !== 'inspect' && t < length * 0.85) return false;
    return start(name);
  }

  function render(renderer, aspect, dt, speed = 0, onGround = true) {
    if (!current) return;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    t += dt;
    current.mixer.update(dt);
    const move = action && current.moves[action];
    let offset = [0, 0, 0, 0, 0, 0];
    if (move) {
      const k = Math.min(t / length, 1);
      if (move.keys) offset = sample(move.keys, k);
      else if (move.kick) offset = sample(KICK, k);
      if (k >= 1) {
        action = null;
        if (move.clip) idle(0.15);
      }
    }
    const ease = 1 - Math.exp(-dt * 10);
    stride += ((onGround ? Math.min(speed / 250, 1) : 0) - stride) * ease;
    drop += ((onGround ? 0 : 1) - drop) * ease;
    bob += dt * 11 * Math.max(stride, 0.001);
    const [x, y, z, rx, ry, rz] = offset;
    const [ax, ay, az] = current.moves.at ?? [0, 0, 0];
    current.hold.position.set(
      ax + x + Math.sin(bob) * 0.008 * stride,
      ay + y - Math.abs(Math.cos(bob)) * 0.01 * stride - 0.012 * drop,
      az + z,
    );
    current.turn.position.copy(current.pivot);
    current.turn.rotation.set(rx, ry, rz);

    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.render(scene, camera);
    renderer.autoClear = auto;
  }

  equip('knife_ct');
  return { equip, play, render };
}
