// The collision world of a converted Source map (tools/vbsp.py): its brushes and prop hulls, box traces as in
// Source, and the climbable faces of its CONTENTS_LADDER brushes.
import { World, brushFromAABB, vec3 } from '../vendor/cs-movement/index.js';

const ZERO = vec3();
const vec = a => vec3(a[0], a[1], a[2]);

export class HullWorld extends World {
  constructor(data) {
    super();
    this.solids = (data.solids ?? []).map(b => ({
      planes: b.p.map(([x, y, z, dist]) => ({ normal: vec3(x, y, z), dist })),
      min: vec(b.a), max: vec(b.b),
    }));
    // a ladder face: the brush grown 2 units out of the face (Source traces the hull 2 units into a ladder),
    // facing: the face's outward normal
    for (const l of data.ladders ?? []) this.ladders.push({ ...brushFromAABB(vec(l.a), vec(l.b)), facing: vec(l.n) });
  }

  trace(start, end, mins, maxs, out) {
    const point = maxs.y - mins.y < 1;    // sight lines and the library's point probes
    return super.trace(start, end, point ? ZERO : mins, point ? ZERO : maxs, out);
  }
}
