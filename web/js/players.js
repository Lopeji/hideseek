// Other players as CS:GO draws them in third person: the agent models (seekers ctm_gign, hiders tm_phoenix) with
// their own animation sets, blended as Source does (playeranim.js), holding the item they hold.
// Files: web/models/players/ from tools/export_players.py.
//
//   const players = await createPlayers(THREE, GLTFLoader);
//   const figure = players.make('seeker');            // 'hider' | 'seeker'
//   scene.add(figure.object3D);                        // feet at the origin, metres; the caller turns it to p.yaw
//   figure.update(dt, p);                              // p: a snapshot player { o, yaw, pitch, duck, da, g, item }
//   figure.event('fire', { alt });                     // 'fire' | 'deploy' | 'hurt'
//   players.setLight(o => cube);                       // optional: light at a point (see LIGHT below)
//
// The map has no scene lights (its surfaces carry baked light), so the models are lit like Source lights models:
// an ambient cube, six colours by direction. LIGHT is the cube used until setLight gives the map's own.
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { AnimSet, Rig, PlayerAnimState } from './playeranim.js';

const AGENTS = { seeker: 'ctm_gign', hider: 'tm_phoenix' };
const KNIFE = { seeker: 'w_knife_default_ct', hider: 'w_knife_default_t' };
const ITEMS = { taser: 'w_eq_taser', healthshot: 'w_eq_healthshot', bumpmine: 'w_eq_bumpmine' };
// [+x, -x, +y, -y, +z, -z] in three.js world axes, gamma space like the map's lightmaps (estimate of a lit room)
const LIGHT = [[0.78, 0.76, 0.72], [0.7, 0.7, 0.7], [1.0, 0.98, 0.94], [0.42, 0.4, 0.38], [0.74, 0.74, 0.74], [0.72, 0.72, 0.72]];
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
      o.userData.look = { map, translucent: m.transparent || m.userData?.translucent === '1', name: m.name };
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
      o.material = material(o.userData.look, cube);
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
    let shown = null, relight = 0;

    return {
      object3D,
      state,
      update(dt, p) {
        state.update(dt, { o: p.o, yaw: p.yaw, pitch: p.pitch ?? 0, duck: p.da ?? p.duck, ground: p.g, item: p.item });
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
          if (c) c.forEach((v, i) => cube[i].set(v[0], v[1], v[2]));
        }
        if (!object3D.visible) return;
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

  return {
    make,
    // fn(o: [x, y, z] game units) -> six [r, g, b] (gamma space, 1 = as lit as a white lightmap texel) or null
    setLight(fn) { lightAt = fn; },
  };
}
