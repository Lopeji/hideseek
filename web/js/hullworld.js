// Plugs GoldSrc clipnode hulls (tools/collision.py) into cs-movement's collision interface.
// The hulls are already grown by the player box, so a box trace becomes a point trace from the hull
// centre through the standing or ducked brush set.
import { World, brushFromAABB, vec3 } from '../vendor/cs-movement/index.js';

const ZERO = vec3();
const vec = a => vec3(a[0], a[1], a[2]);

function toWorld(brushes) {
  const world = new World();
  world.solids = brushes.map(b => ({
    planes: b.p.map(([x, y, z, dist]) => ({ normal: vec3(x, y, z), dist })),
    min: vec(b.a), max: vec(b.b),
  }));
  return world;
}

export class HullWorld extends World {
  constructor(data) {
    super();
    // converted Source maps carry their own brushes: a box trace against them needs no grown hulls
    this.source = data.solids ? toWorld(data.solids) : null;
    this.stand = toWorld(data.stand);
    this.duck = toWorld(data.duck);
    for (const l of data.ladders) {
      // climbable face: the thinner horizontal side of the ladder brush
      const alongX = l.b[0] - l.a[0] < l.b[2] - l.a[2];
      this.ladders.push({ ...brushFromAABB(vec(l.a), vec(l.b)), facing: alongX ? vec3(1, 0, 0) : vec3(0, 0, 1) });
    }
  }

  // which hull, and how far its centre is above the caller's origin (the feet)
  pick(mins, maxs) {
    const height = maxs.y - mins.y;
    return { hull: height > 54 ? this.stand : this.duck, up: mins.y + (height > 36 ? 36 : 18) };
  }

  trace(start, end, mins, maxs, out) {
    if (this.source) {
      const point = maxs.y - mins.y < 1;
      return this.source.trace(start, end, point ? ZERO : mins, point ? ZERO : maxs, out);
    }
    const { hull, up } = this.pick(mins, maxs);
    const r = hull.trace(vec3(start.x, start.y + up, start.z), vec3(end.x, end.y + up, end.z), ZERO, ZERO, out);
    r.endPos.y -= up;
    return r;
  }

  isPositionFree(origin, mins, maxs) {
    if (maxs.y === mins.y) return true;   // the library's point probe under ladders
    if (this.source) return this.source.isPositionFree(origin, mins, maxs);
    const { hull, up } = this.pick(mins, maxs);
    return hull.isPositionFree(vec3(origin.x, origin.y + up, origin.z), ZERO, ZERO);
  }
}
