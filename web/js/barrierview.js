// Invisible barriers in the editor: translucent wireframes of the standing hull parts (where the body's
// centre stops), and which one the view ray meets. THREE is passed in.
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const COLOR = { solid: 0xffaa22, gone: 0x33ff66, aimed: 0xffffff };

export const partsOf = barrier => (barrier.stand.length ? barrier.stand : barrier.duck).map(([, brush]) => brush);

// the face polygons of a convex brush {p: [[nx, ny, nz, dist]]}
export function facesOf({ p: planes }) {
  return planes.map((plane, i) => {
    const n = plane.slice(0, 3), centre = n.map(v => v * plane[3]);
    let u = cross(n, Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]);
    u = u.map(v => v / Math.hypot(...u));
    const w = cross(n, u);
    let face = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([s, t]) => centre.map((c, k) => c + (u[k] * s + w[k] * t) * 1e5));
    planes.forEach((other, j) => {
      if (i === j || !face.length) return;
      const d = face.map(q => dot(other, q) - other[3]), kept = [];
      face.forEach((q, k) => {
        const next = (k + 1) % face.length;
        if (d[k] <= 0.01) kept.push(q);
        if ((d[k] < -0.01 && d[next] > 0.01) || (d[k] > 0.01 && d[next] < -0.01)) {
          const f = d[k] / (d[k] - d[next]);
          kept.push(q.map((v, axis) => v + (face[next][axis] - v) * f));
        }
      });
      face = kept;
    });
    return face;
  }).filter(face => face.length >= 3);
}

// distance along a unit ray to where it enters the brush; 0 if it starts inside, null if it misses
export function rayBrush(origin, direction, { p: planes }) {
  let enter = 0, leave = Infinity;
  for (const plane of planes) {
    const speed = dot(plane, direction), out = dot(plane, origin) - plane[3];
    if (Math.abs(speed) < 1e-9) {
      if (out > 0) return null;
    } else if (speed < 0) enter = Math.max(enter, -out / speed);
    else leave = Math.min(leave, -out / speed);
    if (enter > leave) return null;
  }
  return enter;
}

// The nearest barrier on the ray among members [{name, offset, barriers}] that accept(member, barrier)
// takes. One that the ray starts inside counts only if there is nothing else.
export function aimBarrier(members, origin, direction, accept) {
  let best = null, inside = null;
  for (const member of members) {
    const local = origin.map((v, i) => v - member.offset[i]);
    for (const barrier of member.barriers?.barriers ?? []) {
      if (!accept(member, barrier)) continue;
      for (const brush of partsOf(barrier)) {
        const distance = rayBrush(local, direction, brush);
        if (distance === null) continue;
        if (distance === 0) inside = { member, barrier, distance };
        else if (!best || distance < best.distance) best = { member, barrier, distance };
      }
    }
  }
  return best ?? inside;
}

export function createBarrierView(THREE, members, unit) {
  const group = new THREE.Group();
  group.visible = false;
  const shapes = new Map();   // barrier -> {fill, line}: materials
  const subgroups = members.map(member => {
    const sub = new THREE.Group();
    sub.position.fromArray(member.offset).multiplyScalar(unit);
    for (const barrier of member.barriers?.barriers ?? []) {
      const triangles = [], edges = [];
      for (const face of partsOf(barrier).flatMap(facesOf)) {
        for (let i = 2; i < face.length; i++) triangles.push(...face[0], ...face[i - 1], ...face[i]);
        face.forEach((q, i) => edges.push(...q, ...face[(i + 1) % face.length]));
      }
      const fill = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.1, depthWrite: false, side: THREE.DoubleSide });
      const line = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.7 });
      for (const [Type, points, material] of [[THREE.Mesh, triangles, fill], [THREE.LineSegments, edges, line]]) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(points.map(v => v * unit), 3));
        sub.add(new Type(geometry, material));
      }
      shapes.set(barrier, { fill, line });
    }
    group.add(sub);
    return sub;
  });

  return {
    group,
    // only the maps that are drawn show their barriers
    sync() { members.forEach((m, i) => { subgroups[i].visible = m.model?.visible ?? true; }); },
    paint(removed, aimed) {
      for (const member of members) {
        for (const barrier of member.barriers?.barriers ?? []) {
          const state = barrier === aimed ? 'aimed' : removed[member.name]?.includes(barrier.id) ? 'gone' : 'solid';
          const { fill, line } = shapes.get(barrier);
          fill.color.setHex(COLOR[state]);
          line.color.setHex(COLOR[state]);
          fill.opacity = state === 'aimed' ? 0.3 : 0.1;
          line.depthTest = state !== 'aimed';   // what G would remove is always visible
        }
      }
    },
  };
}
