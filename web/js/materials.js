// Map surfaces as the Source engine draws them: texture * (lightmap | the props' baked vertex light), with
// Source's overbright, the map's env_fog_controller haze, water and glass. Materials from tools/vbsp.py.
import * as THREE from 'three';

// water surfaces move
const waterTime = { value: 0 };

const VS = /* glsl */`
  attribute vec2 lmuv;
  attribute vec3 vcol;
  varying vec2 vUv; varying vec2 vLm; varying vec3 vCol; varying vec3 vWorld;
  #include <fog_pars_vertex>
  #include <skinning_pars_vertex>
  void main() {
    vUv = uv;
    #ifdef HAS_LM
      vLm = lmuv;
    #endif
    vCol = vec3(1.0);
    #ifdef HAS_VCOL
      vCol *= vcol;
    #endif
    vec3 transformed = position;
    #ifdef USE_SKINNING
      #include <skinbase_vertex>
      #include <skinning_vertex>
    #endif
    vec4 p = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      p = instanceMatrix * p;
    #endif
    #ifdef USE_INSTANCING_COLOR
      vCol *= instanceColor;
    #endif
    vWorld = (modelMatrix * p).xyz;
    vec4 mvPosition = modelViewMatrix * p;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }`;

const FS = /* glsl */`
  uniform sampler2D map; uniform sampler2D lightmap; uniform float opacity; uniform float time;
  uniform vec3 haze; uniform vec3 hazeColor;   // haze: start, end (metres), most
  varying vec2 vUv; varying vec2 vLm; varying vec3 vCol; varying vec3 vWorld;
  #include <fog_pars_fragment>
  void main() {
    vec2 st = vUv;
    #ifdef WATER
      st += vec2(0.019, 0.005) * time + 0.012 * sin(vUv.yx * 6.2832 + time * 0.8);
    #endif
    vec4 c = texture2D(map, st);
    #ifdef ALPHA_TEST
      if (c.a < 0.4) discard;              // thin fences and leaves would vanish with distance at 0.5
    #endif
    vec3 light = vCol;
    #ifdef HAS_LM
      light *= texture2D(lightmap, vLm).rgb;
    #endif
    // Source's overbright: baked light is stored at half. "full bright" swaps in a white 1x1
    // lightmap, which must not be doubled
    #ifdef HAS_LM
      light *= textureSize(lightmap, 0).x > 1 ? 2.0 : 1.0;
    #else
      light *= 2.0;
    #endif
    // the game's tonemapping opens up dark rooms: lift the shadows, leave what is bright alone
    light *= 1.0 + 0.45 * max(1.0 - light, 0.0);
    gl_FragColor = vec4(c.rgb * light, c.a * opacity);
    #ifdef WATER
      {
        float glance = pow(1.0 - abs(normalize(cameraPosition - vWorld).y), 3.0);
        float wave = sin(vWorld.x * 2.3 + time * 1.4) * sin(vWorld.z * 1.9 - time * 1.1);
        vec3 sky = vec3(0.45, 0.53, 0.6) * min(light, vec3(1.0));
        gl_FragColor = vec4(mix(gl_FragColor.rgb * (1.0 + 0.12 * wave), sky, glance * 0.65), mix(0.72, 0.95, glance));
      }
    #endif
    #ifdef GLASS
      {
        // window panes are clear, with a little dirt and a sheen of sky at a glancing angle; the textures'
        // own alpha (made for the game's reflective shader) would look frosted
        float facing = abs(dot(normalize(cross(dFdx(vWorld), dFdy(vWorld))), normalize(cameraPosition - vWorld)));
        float sheen = pow(1.0 - min(facing, 1.0), 3.0);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.6, 0.71, 0.8) * min(light, vec3(1.0)), 0.3 + 0.6 * sheen);
        gl_FragColor.a = c.a * 0.22 + 0.04 + 0.4 * sheen;
      }
    #endif
    // the map's env_fog_controller
    gl_FragColor.rgb = mix(gl_FragColor.rgb, hazeColor,
      clamp((distance(vWorld, cameraPosition) - haze.x) / max(haze.y - haze.x, 1.0), 0.0, haze.z));
    #include <fog_fragment>
  }`;

/** Replace a GLTFLoader material of the map with the Source-like shader. Returns the texture so filters
 *  can be toggled. */
export function convertMaterial(mesh, lightmapTex) {
  const old = mesh.material, ud = old.userData || {}, geo = mesh.geometry;
  if (ud.skybox) {
    // the map's sky brushes: they only fill the depth buffer, first, so the sky background shows on
    // them and the rooms beyond do not
    mesh.material = new THREE.MeshBasicMaterial({ name: old.name, colorWrite: false });
    mesh.renderOrder = -1;
    mesh.raycast = () => {};
    old.dispose();                        // not its texture: other materials share it
    return null;
  }
  if (geo.getAttribute('uv1')) geo.setAttribute('lmuv', geo.getAttribute('uv1'));
  if (geo.getAttribute('color')) geo.setAttribute('vcol', geo.getAttribute('color'));
  const defines = {};
  if (ud.lightmapped) defines.HAS_LM = '';
  if (geo.getAttribute('vcol')) defines.HAS_VCOL = '';
  if (old.alphaTest > 0) defines.ALPHA_TEST = '';
  if (ud.water) {
    defines.WATER = '';
    mesh.raycast = () => {};
    mesh.onBeforeRender = () => { waterTime.value = performance.now() / 1000; };
  }
  if (old.transparent && old.name.startsWith('glass/')) defines.GLASS = '';
  if (old.map) {
    old.map.colorSpace = THREE.NoColorSpace;
    old.map.anisotropy = 4;
  }
  mesh.material = new THREE.ShaderMaterial({
    name: old.name, defines, vertexShader: VS, fragmentShader: FS, fog: true,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      map: { value: old.map }, lightmap: { value: lightmapTex }, opacity: { value: old.opacity },
      time: waterTime,
      haze: { value: new THREE.Vector3(...(ud.haze ?? [0, 1, 0])) },
      hazeColor: { value: new THREE.Vector3(...(ud.hazeColor ?? [0, 0, 0])) },
    },
    side: old.side,
    transparent: old.transparent, depthWrite: !old.transparent,
    // decals lie on the surface they are painted on
    polygonOffset: !!ud.decal, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
  });
  old.dispose();
  return mesh.material.uniforms.map.value;
}
