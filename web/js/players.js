// Animated hider and seeker figures (web/models/hider.glb, seeker.glb; tools/export_models.py).
//
//   const players = await createPlayers(THREE, GLTFLoader);
//   const figure = players.make('seeker');          // 'hider' | 'seeker'
//   scene.add(figure.object3D);                      // feet at the origin, metres, facing -Z
//   figure.update(dt, { speed, duck, onGround });    // speed in game units/s; duck bool or 0..1
//
// The map scene has no lights, so the figures use a matcap material (shaded without lights).
import { clone } from 'three/addons/utils/SkeletonUtils.js';

const ROLES = ['hider', 'seeker'];
const WALK = 12, RUN = 165, SLOWER = 15;       // units/s where the clip changes, with some hysteresis
const FADE = 0.18;
const DEFAULT_SPEEDS = { walk: 90, run: 219, crouch_walk: 84 };

// a ball lit from the upper left, looked up by the view space normal
function matcap(THREE, size = 64) {
  const data = new Uint8Array(size * size * 4);
  const light = [-0.35, 0.65, 0.68];
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = (i + 0.5) / size * 2 - 1, y = (j + 0.5) / size * 2 - 1;
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      const lit = Math.max(0, x * light[0] + y * light[1] + z * light[2]);
      const value = Math.min(255, Math.round(255 * (0.3 + 0.75 * lit)));
      data.set([value, value, value, 255], (j * size + i) * 4);
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export async function createPlayers(THREE, GLTFLoader) {
  const loader = new GLTFLoader(), ball = matcap(THREE), materials = new Map();

  const unlit = source => {
    if (!materials.has(source)) {
      materials.set(source, new THREE.MeshMatcapMaterial({ name: source.name, color: source.color, map: source.map, matcap: ball }));
    }
    return materials.get(source);
  };

  const loaded = new Map(await Promise.all(ROLES.map(async role => {
    const gltf = await loader.loadAsync(new URL(`../models/${role}.glb`, import.meta.url).href);
    gltf.scene.traverse(o => {
      if (!o.isMesh) return;
      o.material = unlit(o.material);
      o.frustumCulled = false;       // the bounds of a skinned mesh do not follow its bones
    });
    return [role, gltf];
  })));

  function make(role) {
    const gltf = loaded.get(role) ?? loaded.get('hider');
    const object3D = new THREE.Group(), model = clone(gltf.scene);
    object3D.add(model);
    const mixer = new THREE.AnimationMixer(model);
    const speeds = { ...DEFAULT_SPEEDS, ...gltf.scene.userData.speeds };
    const actions = new Map(gltf.animations.map(clip => [clip.name, mixer.clipAction(clip)]));
    const jump = actions.get('jump');
    jump?.setLoop(THREE.LoopOnce, 1);
    if (jump) jump.clampWhenFinished = true;
    let name = null, air = 0;

    function choose(speed, duck, onGround) {
      // a step off a kerb is not a jump
      if (!onGround && air > 0.08) return 'jump';
      if (duck) return speed > WALK ? 'crouch_walk' : 'crouch_idle';
      if (speed <= WALK) return 'idle';
      return speed > (name === 'run' ? RUN - SLOWER : RUN) ? 'run' : 'walk';
    }

    function show(next) {
      const to = actions.get(next), from = actions.get(name);
      if (!to || to === from) return;
      // keep the legs where they were when going from one walking clip to another
      const phase = from && speeds[name] && speeds[next] ? from.time / from.getClip().duration : 0;
      to.reset();
      to.time = phase * to.getClip().duration;
      to.setEffectiveWeight(1);
      to.play();
      if (from) from.crossFadeTo(to, FADE, false);
      name = next;
    }

    show('idle');
    mixer.update(Math.random() * 2);     // not all breathing together

    return {
      object3D,
      get animation() { return name; },
      update(dt, { speed = 0, duck = false, onGround = true } = {}) {
        air = onGround ? 0 : air + dt;
        show(choose(speed, duck > 0.5, onGround));
        const action = actions.get(name);
        if (action && speeds[name]) action.timeScale = Math.min(1.7, Math.max(0.55, speed / speeds[name]));
        mixer.update(dt);
      },
    };
  }

  return { make };
}
