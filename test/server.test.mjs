// Referee server over real sockets on a random port, with a temporary made-up arena:  node test/server.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import WebSocket from 'ws';
import { createServer } from '../server/server.js';
import { layout, memberSpawn } from '../web/js/arena.js';
import { SetWorld } from '../web/js/setworld.js';
import { vec3 } from '../web/vendor/cs-movement/index.js';

setTimeout(() => { console.error('server test: timed out'); process.exit(1); }, 60000).unref();

// a made-up room with one inner wall, as player-sized hulls (hull brushes are grown by the player box)
const slab = (a, b) => ({
  a, b,
  p: [[1, 0, 0, b[0]], [-1, 0, 0, -a[0]], [0, 1, 0, b[1]], [0, -1, 0, -a[1]], [0, 0, 1, b[2]], [0, 0, -1, -a[2]]],
});
const hull = floor => [
  slab([-576, -128, -576], [576, floor, 576]),
  slab([496, -128, -576], [576, 300, 576]), slab([-576, -128, -576], [-496, 300, 576]),
  slab([-576, -128, 496], [576, 300, 576]), slab([-576, -128, -576], [576, 300, -496]),
  slab([-24, -128, -216], [24, 300, 216]),
];
const room = {
  stand: hull(36), duck: hull(18), box: { a: [-512, -64, -512], b: [512, 256, 512] },
  spawns: [{ pos: [-300, 36, 0], yaw: 90 }], ladders: [], changes: [], landmarks: {},
};
const entries = ['a', 'b'].map(k => [`test-map-${k}-${process.pid}`, room]);
mkdirSync(new URL('../web/data/', import.meta.url), { recursive: true });
const dataFiles = entries.map(([map]) => new URL(`../web/data/${map}.json`, import.meta.url));
for (const f of dataFiles) writeFileSync(f, JSON.stringify(room));
process.on('exit', () => { for (const f of dataFiles) rmSync(f, { force: true }); });
const maps = layout(entries);
const world = new SetWorld(entries.map(([name, data]) => ({ data, offset: maps[name] })));
const MINS = vec3(-16, 0, -16), MAXS = vec3(16, 72, 16);

const name = `test-server-${process.pid}`;
const dir = new URL('../web/arenas/', import.meta.url), file = new URL(`${name}.json`, dir);
const hadDir = existsSync(dir);

// a floor spot near the wall seen in direction d from a map's spawn, or null
function floorAt(x, y, z) {
  const start = vec3(x, y, z);
  if (!world.isPositionFree(start, MINS, MAXS)) return null;
  const down = world.trace(start, vec3(x, y - 64, z), MINS, MAXS);
  return down.fraction < 1 ? [x, down.endPos.y, z] : null;
}
const asPlayer = ([x, y, z]) => ({ origin: { x, y, z }, duck: false });

// hider against a wall; one spot beyond that wall and one in the room, both within tag range
function findWall(los) {
  for (const [map, data] of entries) {
    const [sx, sy, sz] = data.spawns[0].pos.map((v, i) => v + maps[map][i]);
    for (let yaw = 0; yaw < 360; yaw += 15) {
      const dx = Math.sin(yaw * Math.PI / 180), dz = Math.cos(yaw * Math.PI / 180);
      const hit = world.trace(vec3(sx, sy - 35, sz), vec3(sx + dx * 2000, sy - 35, sz + dz * 2000), MINS, MAXS);
      if (hit.fraction === 1) continue;
      const hider = floorAt(hit.endPos.x - dx, hit.endPos.y + 1, hit.endPos.z - dz);
      const room = hider && floorAt(hider[0] - dx * 40, hider[1] + 1, hider[2] - dz * 40);
      // no tag while the seeker still stands where the round put it
      if (!room || entries.some(([n, d]) => Math.hypot(...memberSpawn([], d, maps[n]).pos.map((v, i) => v - hider[i])) <= 96)) continue;
      if (!los(asPlayer(room), asPlayer(hider))) continue;
      for (let past = 34; past <= 62; past += 4) {
        const beyond = floorAt(hider[0] + dx * past, hider[1] + 1, hider[2] + dz * past);
        if (beyond && Math.hypot(...beyond.map((v, i) => v - hider[i])) <= 63 && !los(asPlayer(beyond), asPlayer(hider)))
          return { hider, room, beyond };
      }
    }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
    const v = check();
    if (v) return v;
  }
  assert.fail(`timed out waiting for ${what}`);
}

// a fake client that reports its position every 20 ms
async function client(port, nick) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const c = { ws, events: [], snap: null, spawn: null, pos: null, id: null };
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.t === 'welcome') c.id = m.id;
    if (m.t === 'spawn') { c.spawn = m; c.pos = m.pos; }
    if (m.t === 'snap') c.snap = m;
    if (m.t === 'event') c.events.push(m);
  });
  await new Promise((done, fail) => ws.once('open', done).once('error', fail));
  c.send = m => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  c.timer = setInterval(() => {
    if (c.spawn && ws.readyState === ws.OPEN) c.send({ t: 'state', o: c.pos, yaw: 0, pitch: 0, duck: false, epoch: c.spawn.epoch });
  }, 20);
  c.close = () => { clearInterval(c.timer); ws.terminate(); };
  if (nick) {
    c.send({ t: 'join', name: nick });
    await until('spawn and snap', () => c.id !== null && c.spawn && c.snap);
  }
  return c;
}

const http = (port, path, method = 'GET') => new Promise((done, fail) => {
  request({ host: '127.0.0.1', port, path, method }, res => {
    let body = '';
    res.on('data', d => body += d).on('end', () => done({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', fail).end();
});

let server;
const clients = [];
try {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ maps, doorways: [], spawns: [] }));
  server = await createServer({ arena: name, port: 0, lobbyTime: 0.3, hideTime: 0.5, seekTime: 20, overTime: 0.5 });
  const { port } = server;

  const match = await http(port, '/match');
  assert.deepEqual(JSON.parse(match.body), { arena: name });
  assert.equal((await http(port, '/')).headers['cache-control'], 'no-cache');
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/%2e%2e%2fpackage.json'])
    assert.ok((await http(port, path)).status >= 400, `traversal ${path}`);
  assert.equal((await http(port, '/%zz')).status, 400);
  assert.equal((await http(port, '/match', 'POST')).status, 405);
  console.log('ok http');

  const spots = findWall(server.los);
  assert.ok(spots, 'found a wall to hide behind');

  const a = await client(port, 'alice');
  clients.push(a);
  assert.equal(a.snap.round.phase, 'lobby');
  const b = await client(port, 'bob');
  clients.push(b);
  const first = b.spawn.epoch;
  await until('hiding', () => a.snap.round.phase === 'hiding');
  await until('round spawn', () => b.spawn.epoch > first);
  const role = c => c.snap.players.find(p => p.id === c.id).role;
  const seeker = [a, b].find(c => role(c) === 'seeker'), hider = [a, b].find(c => role(c) === 'hider');
  assert.ok(seeker && hider, 'one seeker, one hider');
  assert.match(seeker.snap.hud, /HIDING .* SEEKER/);
  console.log('ok round starts');

  // bad input of every kind, including a stale epoch and a flood, from an extra client
  const c = await client(port, 'carol');
  clients.push(c);
  assert.ok(c.snap.players.find(p => p.id === c.id).out, 'joined mid round: out');
  clearInterval(c.timer);
  for (const bad of ['{', 'null', '5', '[]', '{"t":"join","name":5}', '{"t":"state"}', '{"t":"state","o":[1,2,1e999]}',
    `{"t":"state","o":[1e999,0,0],"yaw":0,"pitch":0,"duck":false,"epoch":${c.spawn.epoch}}`]) c.send(bad);
  c.send({ t: 'state', o: [1, 2, 3], yaw: 0, pitch: 0, duck: false, epoch: c.spawn.epoch - 1 });
  for (let i = 0; i < 1000; i++) c.send('{}');
  await sleep(150);
  assert.deepEqual(c.snap.players.find(p => p.id === c.id).o, c.spawn.pos, 'none of it moved the player');
  c.send('x'.repeat(5000));
  await until('oversized message closes its socket', () => c.ws.readyState === c.ws.CLOSED);
  await until('leaver removed', () => a.snap.players.length === 2);
  const long = await client(port);
  clients.push(long);
  long.send({ t: 'join', name: 'x'.repeat(17) });
  await sleep(100);
  assert.equal(long.id, null, 'long name refused');
  long.close();
  console.log('ok bad input');

  hider.pos = spots.hider;
  seeker.pos = spots.beyond;
  await until('seeking', () => a.snap.round.phase === 'seeking');
  await sleep(500);
  const seen = a.snap.players.find(p => p.id === seeker.id).o;
  assert.ok(seen.every((v, i) => v === spots.beyond[i]), 'seeker is behind the wall');
  assert.ok(!a.events.some(e => e.type === 'tag'), 'no tag through the wall');
  console.log('ok no tag through a wall');

  seeker.pos = spots.room;
  const tag = await until('tag', () => a.events.find(e => e.type === 'tag'));
  assert.deepEqual([tag.seeker, tag.hider], [seeker.id, hider.id]);
  await until('over', () => a.events.some(e => e.type === 'over' && e.winner === 'seekers'));
  await until('scored', () => a.snap.players.find(p => p.id === seeker.id).tags === 1 && a.snap.players.find(p => p.id === hider.id).deaths === 1);
  console.log('ok tag');

  const epoch = a.spawn.epoch;
  await until('next round', () => a.snap.round.phase === 'hiding' && a.spawn.epoch > epoch);
  b.close();
  await until('over after a disconnect', () => a.snap.round.phase === 'over');
  await until('back to the lobby', () => a.snap.round.phase === 'lobby');
  console.log('ok restart and disconnect');
  console.log('server: ok');
} finally {
  for (const c of clients) c.close();
  await server?.close();
  rmSync(file, { force: true });
  if (!hadDir && existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir);
}
