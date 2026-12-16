// Corridors through map walls (arena "connectors"), added to a collision world as extra open space.
// Free = the base world says free OR the hull fits inside a corridor, so a corridor's floor, walls and
// ceiling are solid exactly where no map is open.
// connectors: [{path: [[x, y, z], ...], width, height}], path = floor centre, each segment along x or z.
// A mouth is a path end on (or past) a map's wall face, at the map's floor height.
import { World, brushFromOrientedBox, vec3, createTraceResult } from '../vendor/cs-movement/index.js';

const HALF = 16, REACH = HALF + 1, EPS = 0.03125, TOL = 1e-4, LANDING_SLOPE = 0.7;
const KEYS = ['x', 'y', 'z'];

// path -> straight runs: {k: axis 0|2, sign, cross, from: corner at start, to: corner at end, pts: [[u, y]]}
function runs(path) {
  const out = [];
  for (let i = 1; i < path.length; i++) {
    const p = path[i - 1], q = path[i];
    const k = Math.abs(q[0] - p[0]) > Math.abs(q[2] - p[2]) ? 0 : 2;
    const sign = Math.sign(q[k] - p[k]);
    if (!sign || Math.abs(q[2 - k] - p[2 - k]) > 0.01) throw new Error(`connector segment ${i} must run along x or z`);
    const last = out.at(-1);
    if (last && last.k === k && last.sign === sign) last.pts.push([sign * q[k], q[1]]);
    else {
      if (last) last.to = true;
      out.push({ k, sign, cross: p[2 - k], from: !!last, to: false, pts: [[sign * p[k], p[1]], [sign * q[k], q[1]]] });
    }
  }
  return out;
}

// corners are level landings, as long as that does not make the ramp too steep
function profile({ pts, from, to }, width) {
  const p = pts.map(v => [...v]);
  const landing = (a, b, ends) => Math.min(width / 2, Math.max(0, (b[0] - a[0] - Math.abs(b[1] - a[1]) / LANDING_SLOPE) / ends));
  const n = p.length - 1;
  const first = from ? landing(p[0], p[1], n === 1 && to ? 2 : 1) : 0;
  const final = to ? landing(p[n - 1], p[n], n === 1 && from ? 2 : 1) : 0;
  const [u0, y0] = p[0], [u1, y1] = p[n];
  if (from) p.splice(0, 1, [u0 - width / 2, y0], [u0 + first, y0]);
  if (to) p.splice(-1, 1, [u1 - final, y1], [u1 + width / 2, y1]);
  // open ends reach just over half a hull further, to meet the base's free space when the path ends on a wall face
  if (!from) p.unshift([u0 - REACH, y0]);
  if (!to) p.push([u1 + REACH, y1]);
  return p.slice(1).map((b, i) => ({ a: p[i], b })).filter(s => s.b[0] - s.a[0] > 1e-6)
    .map(({ a, b }) => ({ u: a[0], y: a[1], end: b[0], slope: (b[1] - a[1]) / (b[0] - a[0]) }));
}

// Where the hull centre may be, as convex cells [{n: outward unit normal, d}], for one hull half height.
// The floor under a box on a slope is at its uphill edge; neighbouring pieces meet where those lines cross.
function cells(run, width, height, half) {
  const pieces = profile(run, width);
  if (!pieces.length || width < 2 * HALF) return [];
  const line = rise => pieces.map(s => ({ slope: s.slope, at0: s.y - s.slope * s.u + rise(Math.abs(s.slope) * HALF) }));
  const floor = line(lift => half + lift), ceil = line(lift => height - half - lift);
  const breaks = lines => lines.slice(1).reduce((found, l, i) => {
    const prev = lines[i], turn = prev.slope - l.slope;
    const u = Math.abs(turn) < 1e-9 ? pieces[i].end : (l.at0 - prev.at0) / turn;
    return [...found, Math.max(u, found.at(-1) ?? -Infinity)];
  }, []);
  const floorAt = breaks(floor), ceilAt = breaks(ceil);
  const lo = run.from ? run.pts[0][0] - width / 2 + HALF : run.pts[0][0] - REACH;
  const hi = run.to ? run.pts.at(-1)[0] + width / 2 - HALF : run.pts.at(-1)[0] + REACH;
  const cuts = [...new Set([lo, hi, ...floorAt, ...ceilAt].filter(u => u >= lo && u <= hi))].sort((a, b) => a - b);

  const plane = (u, y, v, d) => {
    const n = [0, y, 0];
    n[run.k] = u * run.sign; n[2 - run.k] = v;
    const length = Math.hypot(...n);
    return { n: n.map(c => c / length), d: d / length };
  };
  const side = width / 2 - HALF;
  return cuts.slice(1).map((b, i) => {
    const a = cuts[i], mid = (a + b) / 2;
    const f = floor[floorAt.filter(u => u < mid).length], c = ceil[ceilAt.filter(u => u < mid).length];
    return [
      plane(-1, 0, 0, -a), plane(1, 0, 0, b),
      plane(0, 0, 1, run.cross + side), plane(0, 0, -1, side - run.cross),
      plane(f.slope, -1, 0, -f.at0), plane(-c.slope, 1, 0, c.at0),
    ];
  });
}

const dot = (n, p) => n[0] * p[0] + n[1] * p[1] + n[2] * p[2];
const contains = (cell, p) => cell.every(({ n, d }) => dot(n, p) - d <= TOL);

// A lone HullWorld reads the void past its hulls as free: bound it to the model box (they reach 64 beyond).
// SetWorld does this itself.
function voidBox(world) {
  const solids = world.members ? [] : world.stand?.solids ?? [];
  if (!solids.length) return null;
  return {
    a: KEYS.map(k => solids.reduce((v, b) => Math.min(v, b.min[k]), Infinity) + 64),
    b: KEYS.map(k => solids.reduce((v, b) => Math.max(v, b.max[k]), -Infinity) - 64),
  };
}

// A solid slab under every corridor: without it the floor vanishes wherever the corridor crosses a map's open space.
function floorSlabs(connectors) {
  const slabs = new World(), THICK = 8;
  for (const { path, width = 96 } of connectors) {
    for (const run of runs(path)) {
      for (const s of profile(run, width)) {
        const du = s.end - s.u, dy = s.slope * du, length = Math.hypot(du, dy);
        const along = [0, dy / length, 0], up = [0, du / length, 0], across = [0, 0, 0];
        along[run.k] = run.sign * du / length;
        up[run.k] = -run.sign * dy / length;
        across[2 - run.k] = 1;
        const mid = [0, s.y + dy / 2, 0];
        mid[run.k] = run.sign * (s.u + du / 2);
        mid[2 - run.k] = run.cross;
        const centre = mid.map((v, i) => v - up[i] * (THICK / 2 + 0.1));
        slabs.solids.push(brushFromOrientedBox(vec3(...centre), vec3(length / 2, THICK / 2, width / 2),
          vec3(...along), vec3(...up), vec3(...across)));
      }
    }
  }
  return slabs;
}

export function withConnectors(world, connectors = []) {
  if (!connectors.length) return world;
  const build = half => connectors.flatMap(({ path, width = 96, height = 112 }) =>
    runs(path).flatMap(run => cells(run, width, height, half)));
  const stand = build(36), duck = build(18);
  const slabs = floorSlabs(connectors), floorHit = createTraceResult();
  const pick = (mins, maxs) => {
    const tall = maxs.y - mins.y, half = tall > 36 ? 36 : 18;
    return { set: tall > 54 ? stand : duck, up: mins.y + half };
  };

  const box = voidBox(world);
  const inBox = p => !box || p.every((v, i) => v >= box.a[i] - TOL && v <= box.b[i] + TOL);
  const baseFree = (origin, mins, maxs) => (maxs.y === mins.y ||
    inBox([origin.x, origin.y + pick(mins, maxs).up, origin.z])) && world.isPositionFree(origin, mins, maxs);

  // ladders, portals and the rest are inherited from the base world
  const combined = Object.create(world);

  combined.isPositionFree = (origin, mins, maxs) => {
    if (maxs.y !== mins.y && !slabs.isPositionFree(origin, mins, maxs)) return false;
    if (baseFree(origin, mins, maxs)) return true;
    const { set, up } = pick(mins, maxs), p = [origin.x, origin.y + up, origin.z];
    return set.some(cell => contains(cell, p));
  };

  combined.ladderAt = (origin, mins, maxs) => world.ladderAt(origin, mins, maxs);

  const scratch = createTraceResult();
  const openTrace = (start, end, mins, maxs, out) => {
    const { set, up } = pick(mins, maxs);
    const from = [start.x, start.y, start.z], to = [end.x, end.y, end.z];
    const dir = to.map((v, i) => v - from[i]), length = Math.hypot(...dir);
    const feet = t => vec3(...from.map((v, i) => v + dir[i] * t));
    const centre = t => from.map((v, i) => v + dir[i] * t + (i === 1 ? up : 0));
    const goal = vec3(...to);

    // Walk along the move, each time taking whichever open region around us reaches furthest.
    // exit: where that region ends; stop: where a hull halts short of that face.
    let t = 0, stop = 0, normal = null, open = false;
    for (let hop = 0; hop < 32; hop++) {
      let best = null;
      const p = centre(t);
      for (const cell of set) {
        if (!contains(cell, p)) continue;
        let exit = Infinity, face = null, into = 0;
        for (const { n, d } of cell) {
          const speed = dot(n, dir);
          if (speed <= 1e-9) continue;
          const at = Math.max(t, t + (d - dot(n, p)) / speed);
          if (at < exit) { exit = at; face = n; into = speed; }
        }
        if (!best || exit > best.exit) best = { exit, stop: exit - EPS / into, normal: face && vec3(-face[0], -face[1], -face[2]) };
      }
      // just past a face, so that a base wall flush with it is not mistaken for open space
      const probe = hop && length ? Math.min(1, t + EPS / length) : t;
      const at = feet(probe);
      if (baseFree(at, mins, maxs)) {
        const r = world.trace(at, goal, mins, maxs, scratch);
        let reach = r.fraction < 1 ? probe + (1 - probe) * r.fraction : Infinity, halt = reach, face = r.normal;
        if (box) dir.forEach((speed, i) => {   // leaving the model box
          if (!speed) return;
          const edge = ((speed > 0 ? box.b[i] : box.a[i]) - from[i] - (i === 1 ? up : 0)) / speed;
          if (edge >= reach || edge > 1) return;
          reach = Math.max(t, edge); halt = reach - EPS / Math.abs(speed);
          face = vec3(...[0, 1, 2].map(j => j === i ? -Math.sign(speed) : 0));
        });
        if (!best || reach > best.exit) best = { exit: reach, stop: halt, normal: face };
      }
      if (!best) break;
      open = true;
      if (best.exit >= 1 && best.stop >= 1) { stop = 1; normal = null; break; }
      const progress = best.exit > t + 1e-7;
      if (progress || !normal) { stop = Math.max(0, Math.min(1, best.stop)); normal = best.normal; }
      if (!progress || best.exit >= 1) break;
      t = best.exit;
    }

    if (!open) {   // stuck start: as the base does, still clip against what it can
      world.trace(start, end, mins, maxs, out);
      out.startSolid = true;
      return out;
    }
    const hit = stop < 1;
    out.fraction = hit ? stop : 1;
    out.normal = hit ? normal : null;
    out.startSolid = false;
    out.allSolid = false;
    KEYS.forEach((key, i) => { out.endPos[key] = from[i] + dir[i] * out.fraction; });
    return out;
  };

  combined.trace = (start, end, mins, maxs, out = createTraceResult()) => {
    openTrace(start, end, mins, maxs, out);
    const floor = slabs.trace(start, end, mins, maxs, floorHit);
    if (floor.fraction < out.fraction) {
      out.fraction = floor.fraction;
      out.normal = floor.normal;
      KEYS.forEach(key => { out.endPos[key] = floor.endPos[key]; });
    }
    return out;
  };

  return combined;
}
