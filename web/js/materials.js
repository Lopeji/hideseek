// GoldSrc-faithful unlit shading: texture * (lightmap | prop light) in gamma space, plus two dynamic lights
// for the passing train (a line light along its windows and a forward headlight).
import * as THREE from 'three';

export const dyn = {
  brightness: { value: 1.45 },
  trainA: { value: new THREE.Vector3(0, -1e4, 0) },
  trainB: { value: new THREE.Vector3(0, -1e4, 0) },
  trainI: { value: 0 },
  headPos: { value: new THREE.Vector3(0, -1e4, 0) },
  headDir: { value: new THREE.Vector3(0, 0, 1) },
  headI: { value: 0 },
};

// liquids ('!' textures) and the park's pond texture move; GoldSrc also picks its water out by name
const waterTime = { value: 0 };

const VS = /* glsl */`
  attribute vec2 lmuv;
  attribute vec3 vcol;
  varying vec2 vUv; varying vec2 vLm; varying vec3 vCol; varying vec3 vWorld; varying float vShade;
  #include <fog_pars_vertex>
  #include <skinning_pars_vertex>
  void main() {
    vUv = uv;
    #ifdef HAS_LM
      vLm = lmuv;
    #endif
    vCol = vec3(1.0);
    vShade = 1.0;
    #ifdef HAS_VCOL
      vCol *= vcol;
      vShade = vcol.r;                       // prop shading without its light colour, for the ambient floor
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
    #if defined(USE_INSTANCING_COLOR) && !defined(FULLBRIGHT)
      vCol *= instanceColor;
    #endif
    vWorld = (modelMatrix * p).xyz;
    vec4 mvPosition = modelViewMatrix * p;
    #ifdef SPRITE
      // p is the quad corner: take the centre, then lay the corner out in view space
      vec4 centre = vec4(0.0, 0.0, 0.0, 1.0);
      #ifdef USE_INSTANCING
        centre = instanceMatrix * centre;
      #endif
      mvPosition = modelViewMatrix * centre;
      mvPosition.xy += position.xy;
      // pull towards the eye (same size on screen) so the lamp it sits in does not cut it in half
      float d = length(mvPosition.xyz);
      mvPosition.xyz *= max(d - 0.35, 0.1) / max(d, 0.1);
    #endif
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }`;

const FS = /* glsl */`
  uniform sampler2D map; uniform sampler2D lightmap; uniform float brightness; uniform float opacity;
  uniform vec3 trainA; uniform vec3 trainB; uniform float trainI;
  uniform vec3 headPos; uniform vec3 headDir; uniform float headI; uniform float ambient; uniform float time;
  #ifdef SOURCE
    uniform vec3 haze; uniform vec3 hazeColor;   // haze: start, end (metres), most
  #endif
  varying vec2 vUv; varying vec2 vLm; varying vec3 vCol; varying vec3 vWorld; varying float vShade;
  #include <fog_pars_fragment>
  void main() {
    vec2 st = vUv;
    #if defined(LIQUID) || defined(POND)
      st += 0.05 * sin(vUv.yx * 6.2832 + time);                        // GoldSrc-like turbulence
      float ripple = sin(vWorld.x * 2.1 + time * 1.3) * sin(vWorld.z * 1.7 - time)
        + 0.5 * sin((vWorld.x + vWorld.z) * 3.7 + time * 2.1);
    #endif
    #ifdef WATER
      st += vec2(0.019, 0.005) * time + 0.012 * sin(vUv.yx * 6.2832 + time * 0.8);
    #endif
    #ifdef LIQUID
      // the surfaces only: the sides of the water brush are not drawn
      if (abs(normalize(cross(dFdx(vWorld), dFdy(vWorld))).y) < 0.7) discard;
    #endif
    vec4 c = texture2D(map, st);
    #ifdef ALPHA_TEST
      #ifdef SOURCE
        if (c.a < 0.4) discard;            // thin fences and leaves would vanish with distance at 0.5
      #else
        if (c.a < 0.5) discard;
      #endif
    #endif
    vec3 light = vCol;
    #ifdef HAS_LM
      light *= texture2D(lightmap, vLm).rgb;
    #endif
    #if defined(SOURCE)
      // Source's overbright: baked light is stored at half. "full bright" swaps in a white 1x1
      // lightmap, which must not be doubled
      #ifdef HAS_LM
        light *= textureSize(lightmap, 0).x > 1 ? 2.0 : 1.0;
      #else
        light *= 2.0;
      #endif
      // the game's tonemapping opens up dark rooms: lift the shadows, leave what is bright alone
      light *= 1.0 + 0.45 * max(1.0 - light, 0.0);
    #elif defined(TRAIN)
      light *= 0.55;                       // the car is lit from inside, not by the station
    #elif !defined(FULLBRIGHT)
      light *= brightness;
      // cool floor for dark places only, so figures and walls stay readable
      light += ambient * vShade * vec3(0.92, 1.0, 1.2) * max(vec3(1.0) - light, 0.0);
      // light spilling from the train windows (segment light)
      vec3 pa = vWorld - trainA, ba = trainB - trainA;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
      float d = length(pa - ba * h);
      light += trainI * vec3(0.62, 0.72, 0.85) / (1.0 + 0.22 * d * d);
      // headlights: forward cone, inverse-square
      vec3 hp = vWorld - headPos;
      float cone = pow(max(dot(normalize(hp), headDir), 0.0), 6.0);
      light += headI * vec3(1.0, 0.9, 0.72) * (0.15 + cone) * 40.0 / (1.0 + dot(hp, hp));
    #endif
    gl_FragColor = vec4(c.rgb * light, c.a * opacity);
    #ifdef POND
      gl_FragColor.rgb += vec3(0.035, 0.06, 0.07) * max(ripple - 0.4, 0.0) * min(light, vec3(1.0));
    #endif
    #ifdef LIQUID
      // own colour, unlit: these textures are near black and their lightmaps empty
      float glance = pow(1.0 - abs(normalize(cameraPosition - vWorld).y), 3.0);
      vec3 water = vec3(0.045, 0.11, 0.115) + c.rgb + vec3(0.09, 0.14, 0.16) * max(ripple - 0.5, 0.0);
      gl_FragColor = vec4(mix(water, vec3(0.11, 0.17, 0.2), glance), mix(0.45, 0.7, glance));
    #endif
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
    #ifdef SOURCE
      // the map's env_fog_controller
      gl_FragColor.rgb = mix(gl_FragColor.rgb, hazeColor,
        clamp((distance(vWorld, cameraPosition) - haze.x) / max(haze.y - haze.x, 1.0), 0.0, haze.z));
    #endif
    #include <fog_fragment>
  }`;

/** Replace a GLTFLoader material with the GoldSrc shader (materials from tools/vbsp.py, marked
 *  `source`, are lit as in the Source engine instead). Returns the texture so filters can be toggled. */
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
  if (geo.getAttribute('vcol') && !ud.fullbright) defines.HAS_VCOL = '';
  if (ud.fullbright) defines.FULLBRIGHT = '';
  if (ud.sprite) { defines.SPRITE = ''; mesh.raycast = () => {}; }   // glows are not surfaces
  if (ud.train && !ud.fullbright) defines.TRAIN = '';
  if (old.alphaTest > 0) defines.ALPHA_TEST = '';
  const source = !!ud.source, water = source && !!ud.water;
  if (source) defines.SOURCE = '';
  if (water) defines.WATER = '';
  if (source && old.transparent && old.name.startsWith('glass/')) defines.GLASS = '';
  const liquid = old.name.startsWith('!'), pond = old.name === 'c_dammvatten';
  if (liquid) { defines.LIQUID = ''; mesh.raycast = () => {}; }
  if (pond) defines.POND = '';          // a solid floor in the original: it ripples but stays opaque
  if (water) mesh.raycast = () => {};
  if (liquid || pond || water) mesh.onBeforeRender = () => { waterTime.value = performance.now() / 1000; };
  if (old.map) old.map.colorSpace = THREE.NoColorSpace;
  if (source && old.map) old.map.anisotropy = 4;
  mesh.material = new THREE.ShaderMaterial({
    name: old.name, defines, vertexShader: VS, fragmentShader: FS, fog: true,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      map: { value: old.map }, lightmap: { value: lightmapTex }, opacity: { value: old.opacity },
      ambient: { value: ud.ambient ?? 0.12 },
      time: waterTime,
      haze: { value: new THREE.Vector3(...(ud.haze ?? [0, 1, 0])) },
      hazeColor: { value: new THREE.Vector3(...(ud.hazeColor ?? [0, 0, 0])) },
      ...dyn,
    },
    side: source ? old.side : THREE.FrontSide,
    transparent: liquid || old.transparent, depthWrite: !(liquid || old.transparent),
    polygonOffset: liquid || !!ud.decal,
    // water: the brush's underside lies on the bed; decals lie on the surface they are painted on
    polygonOffsetFactor: ud.decal ? -1 : 1, polygonOffsetUnits: ud.decal ? -4 : 4,
    blending: ud.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  old.dispose();
  return mesh.material.uniforms.map.value;
}

/** Film grain + vignette, drawn over the frame. */
export function makePost() {
  const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const mat = new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 }, grain: { value: 0.07 }, res: { value: new THREE.Vector2(1, 1) } },
    vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */`
      uniform float time; uniform float grain; uniform vec2 res;
      void main() {
        vec2 uv = gl_FragCoord.xy / res;
        float n = fract(sin(dot(gl_FragCoord.xy + fract(time) * vec2(91.7, 37.3), vec2(12.9898, 78.233))) * 43758.5453);
        float v = smoothstep(0.95, 0.25, distance(uv, vec2(0.5)) * 1.1);
        gl_FragColor = vec4(vec3(n * grain), mix(0.25, 1.0, v) * (1.0 - grain * 0.6));
      }`,
    depthTest: false, depthWrite: false, transparent: true,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.SrcAlphaFactor,
  });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  return { scene, cam, uniforms: mat.uniforms };
}
