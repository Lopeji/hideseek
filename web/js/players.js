// Other players as CS:GO draws them in third person: the agent models (seekers ctm_gign, hiders tm_phoenix) with
// their own animation sets, blended as Source does (playeranim.js), holding the item they hold.
// Files: web/models/players/ from tools/export_players.py.
//
//   const players = await createPlayers(THREE, GLTFLoader);
//   const figure = players.make('seeker');            // 'hider' | 'seeker'
//   scene.add(figure.object3D);                        // feet at the origin, metres; the caller turns it to p.yaw
//   figure.update(dt, p);                              // p: a snapshot player { o, yaw, pitch, duck, da, g, item }
//   figure.event('fire', { alt });                     // 'fire' | 'deploy' | 'hurt'
//   await players.loadLight('seek_house');             // the map's light for models (light_<map>.json)
//   players.setLight(o => cube);                       // or any other source of light at a point
//
// The map has no scene lights (its surfaces carry baked light), so the models are lit like Source lights models:
// an ambient cube, six colours by direction, from the map's leaf ambient cubes (tools/export_players.py samples
// them on a grid). Values are stored like the map's own light and drawn the same way (materials.js): doubled,
// shadows lifted. LIGHT is the cube used where no map light is known. No sounds here: footsteps and item sounds
// of other players belong to sound.js and game.js.
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { AnimSet, Rig, PlayerAnimState } from './playeranim.js';

const AGENTS = { seeker: 'ctm_gign', hider: 'tm_phoenix' };
const KNIFE = { seeker: 'w_knife_default_ct', hider: 'w_knife_default_t' };
const ITEMS = { taser: 'w_eq_taser', healthshot: 'w_eq_healthshot', bumpmine: 'w_eq_bumpmine' };
// [+x, -x, +y, -y, +z, -z] in three.js world axes, stored like the map's light (doubled when drawn); an estimate
const LIGHT = [[0.4, 0.39, 0.37], [0.36, 0.36, 0.36], [0.5, 0.49, 0.47], [0.22, 0.21, 0.2], [0.38, 0.38, 0.38], [0.37, 0.37, 0.37]];
const CHEST = 36;                // units above the feet where a figure's light is looked up
const RELIGHT = 0.25;            // seconds between light lookups for a figure

const VS = `
#include <common>
#include <skinning_pars_vertex>
#include <fog_pars_vertex>
varying vec2 vUv;
varying vec3 vN;
void main() {
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  #include <fog_vertex>
  vUv = uv;
  vN = normalize(mat3(modelMatrix) * objectNormal);
}`;

const FS = `
uniform sampler2D map;
uniform vec3 cube[6];
uniform float opacity;
varying vec2 vUv;
varying vec3 vN;
#include <fog_pars_fragment>
void main() {
  vec4 c = texture2D(map, vUv);
  vec3 n = normalize(vN), n2 = n * n;
  vec3 light = n2.x * (n.x > 0.0 ? cube[0] : cube[1]) + n2.y * (n.y > 0.0 ? cube[2] : cube[3])
             + n2.z * (n.z > 0.0 ? cube[4] : cube[5]);
  light *= 2.0;                                       // as materials.js: stored at half brightness
  light *= 1.0 + 0.45 * max(1.0 - light, 0.0);        // and the same lift of the shadows
  #ifdef TRANSLUCENT
    gl_FragColor = vec4(c.rgb * light, c.a * opacity);
  #else
    gl_FragColor = vec4(c.rgb * light, opacity);
  #endif
  #include <fog_fragment>
}`;

export async function createPlayers(THREE, GLTFLoader) {
  const loader = new GLTFLoader(), base = new URL('../models/players/', import.meta.url).href;
  const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  white.needsUpdate = true;
  let lightAt = null;
  // the look of each glb material (clones share the material; userData would be deep-copied as JSON)
  const looks = new Map();

  const animsets = new Map();
  const animset = name => {
    if (!animsets.has(name)) {
      animsets.set(name, Promise.all([fetch(`${base}${name}.json`).then(r => r.json()),
        fetch(`${base}${name}.bin`).then(r => r.arrayBuffer())]).then(([head, bin]) => new AnimSet(head, bin)));
    }
    return animsets.get(name);
  };

  // the shared look of a glb material: its texture, translucency
  function prepare(gltf) {
    gltf.scene.traverse(o => {
      if (!o.isMesh) return;
      o.frustumCulled = false;            // the bounds of a skinned mesh do not follow its bones
      const m = o.material, map = m.map ?? white;
      map.colorSpace = THREE.NoColorSpace;  // gamma space throughout, as the map's own shader does
      looks.set(m, { map, translucent: m.transparent || m.userData?.translucent === '1', name: m.name });
    });
    return gltf;
  }

  async function agent(role) {
    const name = AGENTS[role];
    const gltf = prepare(await loader.loadAsync(`${base}${name}.glb`));
    const extras = gltf.scene.userData;
    const set = await animset(extras.animset);
    // the model's bones as the rig wants them: Source local bind transforms, in skeleton (joint) order
    let skeleton = null;
    gltf.scene.traverse(o => { if (o.isSkinnedMesh) skeleton ??= o.skeleton; });
    const bones = skeleton.bones.map((b, i) => ({ name: extras.bones[i].name, parent: extras.bones[i].parent,
      pos: b.position.toArray(), quat: b.quaternion.toArray() }));
    return { gltf, set, rig: new Rig(set, bones), boneIndex: new Map(extras.bones.map((b, i) => [b.name, i])) };
  }

  const itemFiles = [...new Set([...Object.values(KNIFE), ...Object.values(ITEMS)])];
  const [roles, items] = await Promise.all([
    Promise.all(Object.keys(AGENTS).map(async r => [r, await agent(r)])).then(e => new Map(e)),
    Promise.all(itemFiles.map(async f => [f, prepare(await loader.loadAsync(`${base}${f}.glb`))])).then(e => new Map(e)),
  ]);

  function material(look, cube) {
    return new THREE.ShaderMaterial({
      name: look.name, vertexShader: VS, fragmentShader: FS, fog: true,
      defines: look.translucent ? { TRANSLUCENT: '' } : {},
      uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), map: { value: look.map },
        cube: { value: cube }, opacity: { value: 1 } },
      transparent: look.translucent, depthWrite: !look.translucent,
    });
  }

  // a copy of a scene whose meshes draw with this figure's light
  function dress(scene, cube, materials) {
    scene.traverse(o => {
      if (!o.isMesh) return;
      o.material = material(looks.get(o.material), cube);
      materials.push(o.material);
    });
    return scene;
  }

  function make(role) {
    const a = roles.get(role) ?? roles.get('hider');
    const cube = LIGHT.map(c => new THREE.Vector3(...c)), materials = [];
    const model = dress(clone(a.gltf.scene), cube, materials);
    let skeleton = null;
    model.traverse(o => { if (o.isSkinnedMesh) skeleton ??= o.skeleton; });
    const bones = skeleton.bones;
    const object3D = new THREE.Group();
    object3D.add(model);

    // the items, each on the bone it follows (bonemerge), shown while held
    const held = {};
    for (const [id, file] of Object.entries({ knife: KNIFE[role] ?? KNIFE.hider, ...ITEMS })) {
      const gltf = items.get(file), item = dress(gltf.scene.clone(true), cube, materials);
      item.visible = false;
      bones[a.boneIndex.get(gltf.scene.userData.bone)]?.add(item);
      held[id] = item;
    }

    const state = new PlayerAnimState(a.set), pose = a.rig.pose();
    const target = cube.map(v => v.clone());
    let shown = null, relight = 0, lit = false;

    return {
      object3D,
      state,
      update(dt, p) {
        state.update(dt, { o: p.o, yaw: p.yaw, pitch: p.pitch ?? 0, duck: p.da ?? p.duck, ground: p.g, item: p.item,
          ladder: p.l });
        if (state.item !== shown) {
          if (held[shown]) held[shown].visible = false;
          shown = state.item;
          if (held[shown]) held[shown].visible = true;
        }
        // the caller turns the figure to where the player looks; the body turns to its feet
        model.rotation.y = THREE.MathUtils.degToRad(state.feetYaw - p.yaw);
        if ((relight -= dt) <= 0 && lightAt) {
          relight = RELIGHT;
          const c = lightAt(p.o);
          if (c) c.forEach((v, i) => target[i].set(v[0], v[1], v[2]));
          if (c && !lit) cube.forEach((v, i) => v.copy(target[i]));   // the first look-up: no fade from LIGHT
          lit ||= !!c;
        }
        const k = 1 - Math.exp(-dt * 4);                             // walking into shade takes a moment
        cube.forEach((v, i) => v.lerp(target[i], k));
        if (!object3D.visible || object3D.parent?.visible === false) return;   // hidden: keep time, skip the pose
        state.evaluate(a.rig, pose);
        for (let i = 0; i < bones.length; i++) {
          bones[i].position.set(pose.p[3 * i], pose.p[3 * i + 1], pose.p[3 * i + 2]);
          bones[i].quaternion.set(pose.q[4 * i], pose.q[4 * i + 1], pose.q[4 * i + 2], pose.q[4 * i + 3]);
        }
      },
      event(type, options) { state.event(type, options); },
      dispose() { for (const m of materials) m.dispose(); },
    };
  }

  // light_<map>.json -> lightAt(o): the cube of the grid cell at the figure's chest, or the nearest lit cell
  async function loadLight(map) {
    const res = await fetch(`${base}light_${map}.json`);
    if (!res.ok) return false;
    const L = await res.json();
    const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const cells = bytes(L.cells), have = bytes(L.have), [nx, ny, nz] = L.dims;
    const at = (i, j, k) => (i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz && have[(k * ny + j) * nx + i]
      ? (k * ny + j) * nx + i : -1);
    lightAt = o => {
      const p = [o[0], -o[2], o[1] + CHEST];          // game (y up) -> Source
      const g = p.map((v, a) => Math.round((v - L.origin[a]) / L.step[a]));
      let c = at(...g);
      for (let r = 1; c < 0 && r <= 2; r++) {         // a cell in a wall: the nearest lit one
        for (let dk = -r; dk <= r && c < 0; dk++) for (let dj = -r; dj <= r && c < 0; dj++)
          for (let di = -r; di <= r && c < 0; di++) c = at(g[0] + di, g[1] + dj, g[2] + dk);
      }
      if (c < 0) return null;
      return Array.from({ length: 6 }, (_, d) => [0, 1, 2].map(e => cells[c * 18 + d * 3 + e] / 255));
    };
    return true;
  }

  return {
    make,
    loadLight,
    // fn(o: [x, y, z] game units) -> six [r, g, b] (gamma space, 1 = as lit as a white lightmap texel) or null
    setLight(fn) { lightAt = fn; },
  };
}
