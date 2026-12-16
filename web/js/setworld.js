// Several maps merged into one collision world. Each member keeps its own hulls and is asked in its
// local frame (world - offset). A point is free if SOME member has it inside its model-0 box and
// reports it free: a map's outer void is not open space just because the map has no brush there.
// Level links are mostly shut doors walled off in BOTH maps (the original game teleports through
// them), so each such doorway gets a small extra member of its own, a "portal": a tunnel through it.
import { HullWorld } from './hullworld.js';
import { vec3, createTraceResult } from '../vendor/cs-movement/index.js';

const HOPS = 4, PROBE = 1;   // how far past a hit another member is asked to take over

// exports without 'box': the hulls are clipped to the model box grown by 64 (tools/collision.py)
const boxOf = data => data.box ?? {
  a: [0, 1, 2].map(i => data.stand.reduce((v, b) => Math.min(v, b.a[i]), Infinity) + 64),
  b: [0, 1, 2].map(i => data.stand.reduce((v, b) => Math.max(v, b.b[i]), -Infinity) - 64),
};

function copyResult(out, r, [x, y, z]) {
  out.fraction = r.fraction;
  out.normal = r.normal;
  out.startSolid = r.startSolid;
  out.allSolid = r.allSolid;
  out.endPos.x = r.endPos.x + x; out.endPos.y = r.endPos.y + y; out.endPos.z = r.endPos.z + z;
}

const DOOR_GAP = 64, REACH = 24, SLAB = 64;   // portal: widest slab between triggers, overlap into the rooms
const STAND_MINS = vec3(-16, 0, -16), STAND_MAXS = vec3(16, 72, 16);

// a hull-centre box that is free inside and walled all round (floor and ceiling included)
function tunnel(a, b) {
  const slabs = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
    const lo = a.map(v => v - SLAB), hi = b.map(v => v + SLAB);
    if (side) lo[axis] = b[axis]; else hi[axis] = a[axis];
    const p = [0, 1, 2].flatMap(i => [1, -1].map(sign => {
      const plane = [0, 0, 0, sign > 0 ? hi[i] : -lo[i]];
      plane[i] = sign;
      return plane;
    }));
    slabs.push({ p, a: lo, b: hi });
  }
  return slabs;
}

export class SetWorld extends HullWorld {
  // members: [{data, offset: [x, y, z]}], data being the parsed web/data/<map>.json
  constructor(members) {
    const shift = (p, o) => p.map((v, i) => v + o[i]);
    super({
      stand: [], duck: [],
      ladders: members.flatMap(({ data, offset }) => data.ladders.map(l => ({ a: shift(l.a, offset), b: shift(l.b, offset) }))),
    });
    this.members = members.map(({ data, offset }) => this.member(data, offset, boxOf(data)));
    this.portals = this.findPortals(members);   // [{a, b}] free volume for a standing player's centre
  }

  member(data, offset, box) {
    return { offset, box, world: new HullWorld(data), result: createTraceResult(), from: vec3(), to: vec3() };
  }

  // Two maps that link to each other over the same landmark, with their triggers either side of a slab.
  // A portal is only made if a player can stand on both sides of it, at about the same height.
  findPortals(members) {
    const worldBox = (c, o) => ({ a: c.a.map((v, i) => v + o[i]), b: c.b.map((v, i) => v + o[i]) });
    const found = [];
    members.forEach((one, i) => members.slice(i + 1).forEach(two => {
      for (const c of one.data.changes) for (const d of two.data.changes) {
        const l = one.data.landmarks[c.landmark], m = two.data.landmarks[d.landmark];
        if (c.useOnly || d.useOnly || c.landmark !== d.landmark || !l || !m) continue;
        if (l.some((v, k) => Math.abs(v + one.offset[k] - m[k] - two.offset[k]) > 8)) continue;   // not placed together
        const p = worldBox(c, one.offset), q = worldBox(d, two.offset);
        const gap = k => Math.max(p.a[k] - q.b[k], q.a[k] - p.b[k]);
        const axis = [0, 2].find(k => gap(k) > 0 && gap(k) <= DOOR_GAP);
        if (axis === undefined) continue;
        const side = 2 - axis;
        const from = Math.min(p.b[axis], q.b[axis]) - REACH, to = Math.max(p.a[axis], q.a[axis]) + REACH;
        const left = Math.max(p.a[side], q.a[side]) + 16, right = Math.min(p.b[side], q.b[side]) - 16;
        const bottom = Math.max(p.a[1], q.a[1]), top = Math.min(p.b[1], q.b[1]) + 1;
        if (left > right) continue;
        const floors = [from, to].map(t => {
          const at = [0, bottom + 8, 0];
          at[axis] = t; at[side] = (left + right) / 2;
          const start = vec3(...at);
          if (!this.isPositionFree(start, STAND_MINS, STAND_MAXS)) return null;
          const r = this.trace(start, vec3(at[0], at[1] - 48, at[2]), STAND_MINS, STAND_MAXS);
          return r.fraction < 1 ? r.endPos.y : null;
        });
        if (floors.includes(null) || Math.abs(floors[0] - floors[1]) > 18) continue;
        const floor = Math.floor(Math.max(...floors));
        const volume = half => {
          const a = [0, floor + half, 0], b = [0, Math.max(top - half, floor + half), 0];
          a[axis] = from; b[axis] = to; a[side] = left; b[side] = right;
          return { a, b };
        };
        found.push({ stand: volume(36), duck: volume(18) });
      }
    }));
    // added after probing, so that one portal cannot vouch for another
    for (const { stand, duck } of found) {
      const data = { stand: tunnel(stand.a, stand.b), duck: tunnel(duck.a, duck.b), ladders: [] };
      this.members.push(this.member(data, [0, 0, 0], duck));
    }
    return found.map(f => f.stand);
  }

  local(m, p, out) {
    out.x = p.x - m.offset[0]; out.y = p.y - m.offset[1]; out.z = p.z - m.offset[2];
    return out;
  }

  // is the hull centre of a player with feet at p inside the member's box?
  inside(m, p, mins, maxs) {
    const q = this.local(m, p, m.from), y = q.y + this.pick(mins, maxs).up, { a, b } = m.box;
    return q.x >= a[0] && q.x <= b[0] && y >= a[1] && y <= b[1] && q.z >= a[2] && q.z <= b[2];
  }

  freeIn(m, p, mins, maxs) {
    return this.inside(m, p, mins, maxs) && m.world.isPositionFree(m.from, mins, maxs);
  }

  isPositionFree(origin, mins, maxs) {
    if (maxs.y === mins.y) return true;   // as in HullWorld
    return this.members.some(m => this.freeIn(m, origin, mins, maxs));
  }

  traceIn(m, start, end, mins, maxs) {
    return m.world.trace(this.local(m, start, m.from), this.local(m, end, m.to), mins, maxs, m.result);
  }

  // the member, among those accepted, whose trace gets furthest (its result is in .result)
  furthest(start, end, mins, maxs, accept) {
    let best = null;
    for (const m of this.members) {
      if (!accept(m)) continue;
      const r = this.traceIn(m, start, end, mins, maxs);
      if (!best || r.fraction > best.result.fraction) best = m;
    }
    return best;
  }

  trace(start, end, mins, maxs, out = createTraceResult()) {
    const s = vec3(start.x, start.y, start.z), e = vec3(end.x, end.y, end.z);
    let cur = this.furthest(s, e, mins, maxs, m => this.freeIn(m, s, mins, maxs));
    if (!cur) {
      // no member is free here; keep the library's behaviour of still clipping against other brushes
      cur = this.furthest(s, e, mins, maxs, m => this.inside(m, s, mins, maxs));
      if (cur) copyResult(out, cur.result, cur.offset);
      else {
        Object.assign(out, { fraction: 0, normal: null, allSolid: true });
        out.endPos.x = s.x; out.endPos.y = s.y; out.endPos.z = s.z;
      }
      out.startSolid = true;
      return out;
    }
    copyResult(out, cur.result, cur.offset);

    const dx = e.x - s.x, dy = e.y - s.y, dz = e.z - s.z, length = Math.hypot(dx, dy, dz);
    for (let hop = 0; hop < HOPS && out.fraction < 1 && length > 0; hop++) {
      const at = Math.min(1, out.fraction + PROBE / length);
      const p = vec3(s.x + dx * at, s.y + dy * at, s.z + dz * at);
      const next = this.furthest(p, e, mins, maxs, m => m !== cur && this.freeIn(m, p, mins, maxs));
      if (!next) break;
      cur = next;
      copyResult(out, cur.result, cur.offset);
      out.fraction = at + (1 - at) * cur.result.fraction;
    }
    return out;
  }
}
