// Arena = several maps in one space, joined by hand-placed doorways. Pure logic, no three.js or DOM.
// web/arenas/<name>.json, all in game units (Y up), absolute arena coordinates:
//   maps      {mapname: [x, y, z]}   where each map's origin sits; never re-laid out, doorways depend on it
//   doorways  [{a: end, b: end}]     end = {pos: bottom centre, yaw: degrees walking INTO it, width, height}
//   spawns    [{pos: feet, yaw}]     yaw as the player's (0 looks -Z)
//   removed   {mapname: [id]}        invisible barriers taken out (web/data/<map>.barriers.json, tools/barriers.py)
//   connectors                       see connectors.js

export const NAME = /^[a-z0-9_-]+$/;
export const DOOR = { width: 64, height: 96 };
const GAP = 2048;

// exports without 'box': the hulls are clipped to the model box grown by 64 (as in setworld.js)
export const boxOf = data => data.box ?? {
  a: [0, 1, 2].map(i => data.stand.reduce((v, b) => Math.min(v, b.a[i]), Infinity) + 64),
  b: [0, 1, 2].map(i => data.stand.reduce((v, b) => Math.max(v, b.b[i]), -Infinity) - 64),
};

// a row along X, GAP units between neighbouring boxes
export function layout(entries) {   // [[name, data]]
  const maps = {};
  let cursor = 0;
  for (const [name, data] of entries) {
    const { a, b } = boxOf(data), x = Math.ceil(cursor - a[0]);
    maps[name] = [x, 0, 0];
    cursor = x + b[0] + GAP;
  }
  return maps;
}

// Where a player enters the arena for one member: an arena spawn inside it, else the map's own, else its middle.
export function memberSpawn(spawns, data, offset) {
  const { a, b } = boxOf(data);
  const own = spawns.find(s => [0, 2].every(i => s.pos[i] >= a[i] + offset[i] && s.pos[i] <= b[i] + offset[i]));
  if (own) return { pos: own.pos, yaw: own.yaw, solid: true };
  const s = data.spawns[0];
  if (s) return { pos: [s.pos[0] + offset[0], s.pos[1] - 36 + offset[1], s.pos[2] + offset[2]], yaw: s.yaw - 90, solid: true };
  return { pos: [0, 1, 2].map(i => (a[i] + b[i]) / 2 + offset[i]), yaw: 0, solid: false };
}

// yaw of walking into a wall whose normal (towards the player) is n
export const yawInto = n => Math.atan2(n[0], n[2]) * 180 / Math.PI;

// distance the doorway plane stands out from a wall: just past where the player's square hull can reach (17 if axis-aligned)
export function standOff(n) {
  const len = Math.hypot(n[0], n[2]);
  return 16 * (Math.abs(n[0]) + Math.abs(n[2])) / len + 1;
}

// index of the doorway with an end closest to p, within max units; -1 if none
export function nearestDoor(doorways, p, max = Infinity) {
  let best = -1, dist = max;
  doorways.forEach((pair, i) => {
    for (const { pos, height } of [pair.a, pair.b]) {
      const d = Math.hypot(pos[0] - p[0], pos[1] + height / 2 - p[1], pos[2] - p[2]);
      if (d <= dist) { dist = d; best = i; }
    }
  });
  return best;
}

const HULLS = ['stand', 'duck'];
const sameBox = (brush, cell) => !!brush && ['a', 'b'].every(k => brush[k].every((v, i) => v === cell[k][i]));

// A map's collision data without the barriers in ids. Every cell they were cut from is replaced by what
// stays of it: the part with something visible there, and the parts of barriers that are still in.
// Removes nothing if barriers were computed from other collision data (run tools/barriers.py again).
export function applyRemovals(data, barriers, ids) {
  if (!ids?.length || !barriers) return data;
  const stale = HULLS.some(h => data[h].length !== barriers.count[h]
    || Object.entries(barriers.cells[h]).some(([i, cell]) => !sameBox(data[h][i], cell)));
  if (stale) {
    console.warn('barriers are out of date, run tools/barriers.py');
    return data;
  }
  const gone = new Set(ids), out = { ...data, box: boxOf(data) };
  for (const h of HULLS) {
    const cut = new Set(barriers.barriers.filter(b => gone.has(b.id)).flatMap(b => b[h].map(([i]) => i)));
    out[h] = [
      ...data[h].filter((_, i) => !cut.has(i)),
      ...[...cut].flatMap(i => barriers.cells[h][i].keep),
      ...barriers.barriers.filter(b => !gone.has(b.id)).flatMap(b => b[h].filter(([i]) => cut.has(i)).map(([, brush]) => brush)),
    ];
  }
  return out;
}

// The arena with another set of maps. Maps that stay keep their offsets, new ones go to the right of them.
// What belonged to a map that goes (a doorway with an end there, a spawn, a corridor) goes with it.
// datas: {mapname: collision data} for every old and new map.
export function editMaps(arena, datas, names) {
  const old = Object.entries(arena.maps);
  // how far p is from a map's box; a doorway can stand a little outside the map it belongs to
  const away = (p, [name, offset]) => {
    const { a, b } = boxOf(datas[name]);
    return Math.hypot(...p.map((v, i) => Math.max(a[i] + offset[i] - v, 0, v - b[i] - offset[i])));
  };
  const stays = p => !old.length || names.includes(old.reduce((best, m) => away(p, m) < away(p, best) ? m : best)[0]);

  const maps = Object.fromEntries(old.filter(([name]) => names.includes(name)));
  let right = -Infinity;
  for (const [name, offset] of Object.entries(maps)) right = Math.max(right, offset[0] + boxOf(datas[name]).b[0]);
  for (const name of names) {
    if (maps[name]) continue;
    const { a, b } = boxOf(datas[name]), x = right === -Infinity ? Math.ceil(-a[0]) : Math.ceil(right + GAP - a[0]);
    maps[name] = [x, 0, 0];
    right = x + b[0];
  }
  return {
    ...arena,
    maps,
    doorways: (arena.doorways ?? []).filter(d => stays(d.a.pos) && stays(d.b.pos)),
    spawns: (arena.spawns ?? []).filter(s => stays(s.pos)),
    connectors: (arena.connectors ?? []).filter(c => c.path.every(stays)),
    removed: Object.fromEntries(Object.entries(arena.removed ?? {}).filter(([name]) => names.includes(name))),
  };
}
