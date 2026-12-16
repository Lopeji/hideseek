import assert from 'node:assert/strict';
import { loadArena } from '../server/server.js';
import { PlayerController, DEFAULT_SETTINGS, vec3 } from '../web/vendor/cs-movement/index.js';

const { world, spawns, seekerSpawns } = loadArena('seek_house');
let bad = 0;
for (const [i, s] of [...spawns, ...seekerSpawns].entries()) {
  const p = new PlayerController(world, structuredClone(DEFAULT_SETTINGS), vec3(s.pos[0], s.pos[1] + 2, s.pos[2]));
  for (let t = 0; t < 256; t++) p.tick(1 / 128);
  const moved = Math.hypot(p.origin.x - s.pos[0], p.origin.z - s.pos[2]);
  const ok = p.onGround && Math.abs(p.origin.y - s.pos[1]) < 40;
  if (!ok) bad++;
  console.log(ok ? 'ok  ' : 'BAD ', i, s.pos.join(), '->', Math.round(p.origin.y), Math.round(moved));
}
assert.equal(bad, 0);
assert(world.doors.some(d => d.gate));
console.log('house ok');
