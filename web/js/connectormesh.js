// Connectors: corridors cut through map walls.
// {path: [[x,y,z],...], width, height}: floor-centre points in game units (Y up). Each segment runs along x or z,
// y may ramp. Turns are flat squares of side `width`; ramps run between them.
// Coordinates are absolute arena coordinates: keep the returned Group at the scene origin.
// No three.js import: the maths is testable in node, and THREE is passed in.

const UNIT = 0.0254;
const EPS = 1;          // units the cut reaches past the corridor's faces
const STEP = 48;        // longest lit slice
const LAMP = 192;       // lamp spacing
const TILE = 64;        // units per texture repeat

/** Path -> pieces {a: [x,y,z], b: [x,y,z], dx, dz, len, corner, walls: [side normals [x,z]], mouthA, mouthB}. */
export function corridorPieces({ path, width }) {
  const h = width / 2;
  const segs = [];
  for (let i = 1; i < path.length; i++) {
    const p = path[i - 1], q = path[i], x = q[0] - p[0], z = q[2] - p[2];
    if (Math.abs(x) > 1e-6 && Math.abs(z) > 1e-6) throw new Error(`connector segment ${i} changes both x and z`);
    const len = Math.abs(x) + Math.abs(z);
    if (len < 1e-6) throw new Error(`connector segment ${i} has no horizontal length`);
    segs.push({ p, q, len, dx: Math.sign(Math.abs(x) > 1e-6 ? x : 0), dz: Math.sign(Math.abs(z) > 1e-6 ? z : 0) });
  }
  const turns = segs.slice(1).map((s, i) => {
    const dot = s.dx * segs[i].dx + s.dz * segs[i].dz;
    if (dot < 0) throw new Error(`connector doubles back at point ${i + 1}`);
    return dot === 0;
  });
  const pieces = [];
  segs.forEach((s, i) => {
    const t0 = turns[i - 1] ? h : 0, t1 = s.len - (turns[i] ? h : 0);
    if (t1 < t0 - 1e-6) throw new Error(`connector segment ${i + 1} is shorter than its corners`);
    const at = (t, y) => [s.p[0] + s.dx * t, y, s.p[2] + s.dz * t];
    const side = [[-s.dz, s.dx], [s.dz, -s.dx]];
    if (t1 - t0 > 1e-6) pieces.push({ a: at(t0, s.p[1]), b: at(t1, s.q[1]), dx: s.dx, dz: s.dz, len: t1 - t0,
      corner: false, walls: side, mouthA: i === 0, mouthB: i === segs.length - 1 });
    if (turns[i]) {
      const n = segs[i + 1];
      // walls only where neither leg opens: ahead of the incoming leg, behind the outgoing one
      pieces.push({ a: at(s.len - h, s.q[1]), b: at(s.len + h, s.q[1]), dx: s.dx, dz: s.dz, len: width,
        corner: true, walls: [[s.dx, s.dz], [-n.dx, -n.dz]], mouthA: false, mouthB: false });
    }
  });
  return pieces;
}

/** The pieces as surfaces: {kind, pts: 4 x [x,y,z] wound to face into the corridor, normal}. */
export function corridorQuads(connector) {
  const { width, height } = connector, h = width / 2, quads = [];
  const add = (kind, pts, normal) => {
    const [p, q, r] = pts, u = q.map((v, i) => v - p[i]), v = r.map((w, i) => w - p[i]);
    const facing = (u[1] * v[2] - u[2] * v[1]) * normal[0] + (u[2] * v[0] - u[0] * v[2]) * normal[1]
      + (u[0] * v[1] - u[1] * v[0]) * normal[2];
    quads.push({ kind, pts: facing > 0 ? pts : [...pts].reverse(), normal });
  };
  for (const pc of corridorPieces(connector)) {
    const { a, b, dx, dz } = pc;
    const at = (end, side, up) => [end[0] - dz * side, end[1] + up, end[2] + dx * side];
    // the floor laps over the sliver of map floor cut away just outside each mouth
    const lap = (end, k) => [end[0] + dx * k, end[1], end[2] + dz * k];
    const fa = pc.mouthA ? lap(a, -EPS) : a, fb = pc.mouthB ? lap(b, EPS) : b;
    add('floor', [at(fa, -h, 0), at(fb, -h, 0), at(fb, h, 0), at(fa, h, 0)], [0, 1, 0]);
    add('ceiling', [at(a, -h, height), at(b, -h, height), at(b, h, height), at(a, h, height)], [0, -1, 0]);
    for (const [nx, nz] of pc.walls) {
      let p, q;
      if (nx * dx + nz * dz === 0) {            // along the corridor
        const s = -nx * dz + nz * dx > 0 ? h : -h;
        p = at(a, s, 0); q = at(b, s, 0);
      } else {                                  // across it (corners only)
        const end = nx * dx + nz * dz > 0 ? b : a;
        p = at(end, -h, 0); q = at(end, h, 0);
      }
      add('wall', [p, q, [q[0], q[1] + height, q[2]], [p[0], p[1] + height, p[2]]], [-nx, 0, -nz]);
    }
  }
  return quads;
}

/** Cut volumes, one per piece: origin, direction, length, half width, floor y at each end, height (units). */
export function corridorVolumes(connectors) {
  return connectors.flatMap(c => corridorPieces(c).map(p => ({
    ox: p.a[0], oz: p.a[2], dx: p.dx, dz: p.dz, len: p.len, half: c.width / 2, y0: p.a[1], y1: p.b[1], height: c.height,
  })));
}

/** Same test as the shader below. */
export function insideVolume(v, [x, y, z], eps = EPS) {
  const s = (x - v.ox) * v.dx + (z - v.oz) * v.dz, c = (z - v.oz) * v.dx - (x - v.ox) * v.dz;
  if (s < -eps || s > v.len + eps || Math.abs(c) > v.half + eps) return false;
  const up = y - (v.y0 + (v.y1 - v.y0) * Math.min(Math.max(s / v.len, 0), 1));
  return up >= -eps && up <= v.height + eps;
}

// ---- three.js side ----

function texture(THREE, kind) {
  const n = 128, data = new Uint8Array(n * n * 4);
  const hash = (x, y) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let rgb;
    if (kind === 'wall') {                       // glazed tiles, dark grout
      const grout = x % 32 < 2 || y % 32 < 2, k = grout ? 0.5 : 0.92 + 0.08 * hash(x >> 5, y >> 5);
      rgb = [168, 172, 158].map(v => v * k + (hash(x, y) - 0.5) * 10);
    } else {                                     // concrete
      const base = kind === 'floor' ? 104 : 126;
      const k = base + (hash(x, y) - 0.5) * 26 + (hash(x >> 3, y >> 3) - 0.5) * 18 - (x < 1 || y < 1 ? 30 : 0);
      rgb = [k, k * 0.99, k * 0.95];
    }
    data.set([...rgb, 255], (y * n + x) * 4);
  }
  const tex = new THREE.DataTexture(data, n, n);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

// unlit and in gamma space, like the maps (materials.js)
function material(THREE, map) {
  return new THREE.ShaderMaterial({
    fog: true,
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), map: { value: map } },
    vertexShader: `
      attribute float light; varying vec2 vUv; varying float vLight;
      #include <fog_pars_vertex>
      void main() {
        vUv = uv; vLight = light;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: `
      uniform sampler2D map; varying vec2 vUv; varying float vLight;
      #include <fog_pars_fragment>
      void main() {
        gl_FragColor = vec4(texture2D(map, vUv).rgb * vLight, 1.0);
        #include <fog_fragment>
      }`,
  });
}

export function buildConnectorMeshes(THREE, connectors = []) {
  const group = new THREE.Group();
  group.name = 'connectors';
  const out = {};
  for (const kind of ['floor', 'wall', 'ceiling']) out[kind] = { position: [], uv: [], light: [], index: [] };
  for (const connector of connectors) {
    // faces sit on the cut boundary, else a hairline of sky shows round each mouth
    const lined = { ...connector, width: connector.width + 2 * EPS, height: connector.height + EPS };
    for (const { kind, pts, normal } of corridorQuads(lined)) {
      const g = out[kind], [p0, p1, p2, p3] = pts;
      const mix = (p, q, t) => p.map((v, i) => v + (q[i] - v) * t);
      const span = (p, q) => Math.hypot(q[0] - p[0], q[2] - p[2]);
      const nu = Math.max(1, Math.ceil(span(p0, p1) / STEP)), nv = Math.max(1, Math.ceil(span(p0, p3) / STEP));
      const base = g.position.length / 3;
      // floor height under the wall's vertices, for v and the darker skirting
      const low = kind === 'wall' ? pts.filter((p, i) => pts.some((q, j) => i !== j && p[0] === q[0] && p[2] === q[2] && p[1] < q[1])) : [];
      for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
        const p = mix(mix(p0, p1, i / nu), mix(p3, p2, i / nu), j / nv);
        g.position.push(p[0] * UNIT, p[1] * UNIT, p[2] * UNIT);
        let up = 0;
        if (low.length === 2) {
          const [a, b] = low, l = span(a, b), t = l ? span(a, p) / l : 0;
          up = p[1] - (a[1] + (b[1] - a[1]) * t);
        }
        if (kind === 'wall') g.uv.push((normal[0] ? p[2] : p[0]) / TILE, up / TILE);
        else g.uv.push(p[0] / TILE, p[2] / TILE);
        const pool = 0.5 + 0.5 * Math.cos(((p[0] + p[2]) / LAMP) * 2 * Math.PI);
        const shade = kind === 'floor' ? 0.95 : kind === 'ceiling' ? 0.7
          : (normal[0] ? 0.9 : 1.05) * (0.7 + 0.3 * Math.min(up / 32, 1));
        g.light.push((0.65 + 0.45 * pool) * shade);
      }
      for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i, b = a + 1, c = b + nu + 1, d = a + nu + 1;
        g.index.push(a, b, c, a, c, d);
      }
    }
  }
  for (const [kind, g] of Object.entries(out)) {
    if (!g.index.length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(g.position, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(g.uv, 2));
    geo.setAttribute('light', new THREE.Float32BufferAttribute(g.light, 1));
    geo.setIndex(g.index);
    // front faces only: from a room, a stretch of corridor sticking into it does not block the view
    const mesh = new THREE.Mesh(geo, material(THREE, texture(THREE, kind)));
    mesh.name = `connector-${kind}`;
    mesh.userData.connector = true;
    group.add(mesh);
  }
  return group;
}

const MAIN = /void\s+main\s*\(\s*(?:void)?\s*\)\s*\{/;

function cutCode(count, world) {
  return `
    uniform vec4 cutA[${count}]; uniform vec4 cutB[${count}]; uniform float cutH[${count}];
    bool inCut(vec3 w) {
      for (int i = 0; i < ${count}; i++) {
        vec2 o = w.xz - cutA[i].xy, d = cutA[i].zw;
        float s = dot(o, d), c = o.y * d.x - o.x * d.y, e = ${(EPS * UNIT).toFixed(5)};
        if (s < -e || s > cutB[i].x + e || abs(c) > cutB[i].y + e) continue;
        float up = w.y - mix(cutB[i].z, cutB[i].w, clamp(s / cutB[i].x, 0.0, 1.0));
        if (up >= -e && up <= cutH[i] + e) return true;
      }
      return false;
    }
    void main() {
      if (inCut(${world})) discard;`;
}

/** Discard the map's fragments inside every corridor. Safe to call again with other connectors. */
export function cutOpenings(THREE, mapRoot, connectors = []) {
  const volumes = corridorVolumes(connectors), count = volumes.length;
  const uniforms = {
    cutA: { value: volumes.map(v => new THREE.Vector4(v.ox * UNIT, v.oz * UNIT, v.dx, v.dz)) },
    cutB: { value: volumes.map(v => new THREE.Vector4(v.len * UNIT, v.half * UNIT, v.y0 * UNIT, v.y1 * UNIT)) },
    cutH: { value: volumes.map(v => v.height * UNIT) },
  };
  const key = JSON.stringify(volumes);
  mapRoot.traverse(mesh => {
    if (!mesh.isMesh || mesh.userData.connector) return;
    for (const m of [mesh.material].flat()) {
      if (m.defines?.SPRITE !== undefined) continue;          // vWorld is not the drawn position for glows
      const was = m.userData.cut;
      if (was?.key === key || (!was && !count)) continue;
      const shader = m.isShaderMaterial;
      const orig = was?.orig ?? { fragmentShader: m.fragmentShader, compile: m.onBeforeCompile, cacheKey: m.customProgramCacheKey };
      m.userData.cut = { key, orig };
      if (shader && /varying\s+vec3[^;]*\bvWorld\b/.test(orig.fragmentShader)) {
        m.fragmentShader = count ? orig.fragmentShader.replace(MAIN, () => cutCode(count, 'vWorld')) : orig.fragmentShader;
        Object.assign(m.uniforms, uniforms);
      } else {
        // built-in materials: bring our own world position
        m.onBeforeCompile = (s, renderer) => {
          orig.compile.call(m, s, renderer);
          if (!count) return;
          Object.assign(s.uniforms, uniforms);
          s.vertexShader = 'varying vec3 vCutW;\n' + s.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
            vec4 cutP = vec4(transformed, 1.0);
            #ifdef USE_INSTANCING
              cutP = instanceMatrix * cutP;
            #endif
            vCutW = (modelMatrix * cutP).xyz;`);
          if (s.vertexShader.includes('vCutW ='))
            s.fragmentShader = 'varying vec3 vCutW;\n' + s.fragmentShader.replace(MAIN, () => cutCode(count, 'vCutW'));
        };
        m.customProgramCacheKey = () => `${orig.cacheKey.call(m)}|cut${count}`;
      }
      m.needsUpdate = true;
    }
  });
}
