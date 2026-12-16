// The CS game on the referee server: knife, zeus, health shot and boost mine on seek_house:  node test/items.test.mjs
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer } from '../server/server.js';
import { newKit, spend, allowed, findVictim, isBackstab, touchesMine, ZEUS } from '../web/js/house.js';
import { createRound } from '../web/js/round.js';

setTimeout(() => { console.error('items test: timed out'); process.exit(1); }, 90000).unref();

{ // the pure rules
  const kit = newKit();
  assert.ok(spend(kit, 'knife', 10, 'stab') && !spend(kit, 'knife', 10.5), 'a stab takes a while');
  assert.ok(spend(kit, 'taser', 12) && !spend(kit, 'taser', 14), 'one zeus shot');
  assert.ok(!spend(kit, 'taser', 12 + 29) && spend(kit, 'taser', 12 + 31), 'then it recharges');
  assert.ok(!allowed('taser', 'hider') && !allowed('healthshot', 'seeker') && allowed('taser', null) && allowed('bumpmine', 'hider'));
  assert.ok(isBackstab([0, 0, 50], [0, 0, 0], 0) && !isBackstab([0, 0, 50], [0, 0, 0], 180));
  assert.ok(touchesMine([0, 0, 0], [-100, 0, 0], [100, 0, 0]) && !touchesMine([0, 0, 0], [-100, 80, 0], [100, 80, 0]));
  const open = { trace: () => ({ fraction: 1, startSolid: false }) }, wall = { trace: () => ({ fraction: 0.5, startSolid: false }) };
  const target = { o: [0, 0, -60], duck: false }, eye = [0, 64, 0], ahead = [0, 0, -1];
  assert.equal(findVictim(open, eye, ahead, [target], 48), target);
  assert.equal(findVictim(wall, eye, ahead, [target], 48), null, 'not through a wall');
  assert.equal(findVictim(open, eye, [0, 0, 1], [target], 48), null, 'not behind the attacker');

  // getting close is not a tag in the CS game
  const round = createRound({ los: () => true, touchTag: false, hideTime: 1 });
  const players = [{ id: 1, origin: { x: 0, y: 0, z: 0 } }, { id: 2, origin: { x: 1, y: 0, z: 0 } }];
  round.start(players);
  assert.deepEqual(round.tag(1, 2), [], 'not while hiding');
  round.step(2, players);
  assert.equal(round.state.roles[2], 'hider');
  assert.deepEqual(round.tag(1, 2).map(e => e.type), ['tag', 'phase', 'over']);
  console.log('ok rules');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, check, ms = 6000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
    const v = check();
    if (v) return v;
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function client(port, nick) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const c = { ws, events: [], launches: 0, snap: null, spawn: null, pos: null, yaw: 0, id: null };
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.t === 'welcome') c.id = m.id;
    if (m.t === 'spawn') { c.spawn = m; c.pos = m.pos; }
    if (m.t === 'snap') c.snap = m;
    if (m.t === 'event') c.events.push(m);
    if (m.t === 'launch') c.launches++;
  });
  await new Promise((done, fail) => ws.once('open', done).once('error', fail));
  c.send = m => ws.send(JSON.stringify(m));
  c.report = () => c.send({ t: 'state', o: c.pos, yaw: c.yaw, pitch: 0, duck: false, epoch: c.spawn.epoch });
  c.timer = setInterval(() => { if (c.spawn && ws.readyState === ws.OPEN) c.report(); }, 20);
  c.act = (item, extra = {}) => { c.report(); c.send({ t: 'act', item, alt: false, yaw: c.yaw, pitch: 0, ...extra }); };
  c.close = () => { clearInterval(c.timer); ws.terminate(); };
  c.send({ t: 'join', name: nick });
  await until('spawn and snap', () => c.id !== null && c.spawn && c.snap);
  return c;
}

let server;
const clients = [];
try {
  server = await createServer({ arena: 'seek_house', port: 0, lobbyTime: 0.3, hideTime: 0.8, seekTime: 40, overTime: 0.5 });
  const a = await client(server.port, 'alice'), b = await client(server.port, 'bob');
  clients.push(a, b);
  const role = c => c.snap.players.find(p => p.id === c.id).role;
  const count = (c, type) => c.events.filter(e => e.type === type).length;

  // a new round: the two of them, and an open spot: the hider where it spawned, the seeker just south of it
  async function begin() {
    const epoch = a.spawn.epoch;
    await until('a new round', () => a.spawn.epoch > epoch && a.snap.round.phase === 'hiding' && b.snap.round.phase === 'hiding', 10000);
    const seeker = [a, b].find(c => role(c) === 'seeker'), hider = [a, b].find(c => c !== seeker);
    const spot = [341, 66, 1015];
    return { seeker, hider, spot, near: d => [spot[0], spot[1], spot[2] + d] };
  }

  let r = await begin();
  r.hider.pos = r.spot;
  r.hider.yaw = 180;   // facing +Z, where the seeker comes from
  r.seeker.act('knife');
  await until('seeking', () => a.snap.round.phase === 'seeking');
  r.seeker.pos = r.near(60);
  await sleep(300);
  assert.equal(count(a, 'hit'), 0, 'no touch tag, and nothing from the frozen seeker');
  assert.equal(r.hider.snap.you.hp, 100);
  r.hider.yaw = 0;
  r.hider.act('knife', { yaw: 180 });
  await sleep(150);
  assert.equal(count(a, 'hit'), 0, 'a hider cannot hurt a seeker');
  r.hider.yaw = 180;
  await sleep(300);   // past the lag window

  r.seeker.act('knife');
  await until('slash', () => r.hider.snap.you.hp === 60);
  assert.equal(r.seeker.snap.you.hp, 100);
  console.log('ok knife: 40 from the front');

  r.hider.act('healthshot');
  await until('healed', () => r.hider.snap.you.hp === 100);
  assert.ok(r.hider.snap.you.boost > 3 && r.hider.snap.you.stock.healthshot === 0);
  assert.equal(count(a, 'heal'), 1);
  console.log('ok health shot: capped at 100, speed boost, one use');

  r.seeker.act('knife', { alt: true });
  await until('stab', () => r.hider.snap.you.hp === 35);
  await sleep(1100);
  r.seeker.act('knife', { alt: true });
  await until('tag', () => count(a, 'tag') === 1);
  assert.equal(a.events.find(e => e.type === 'tag').item, 'knife');
  await until('seekers win', () => a.events.some(e => e.type === 'over' && e.winner === 'seekers'));
  console.log('ok stab: 65, then tagged');

  // the next round: the zeus, out of range and then in range
  r = await begin();
  r.hider.pos = r.spot;
  r.hider.yaw = 180;
  await until('seeking', () => a.snap.round.phase === 'seeking');
  r.seeker.pos = r.near(ZEUS.range + 60);
  await sleep(350);
  const hits = count(a, 'hit');
  r.seeker.act('taser');
  await until('shot spent', () => r.seeker.snap.you.stock.taser === 0);
  assert.equal(count(a, 'hit'), hits, 'too far');
  r.seeker.pos = r.near(100);
  await sleep(1100);
  r.seeker.act('taser');
  await sleep(150);
  assert.equal(count(a, 'hit'), hits, 'still recharging');
  console.log('ok zeus: short range, one shot');

  // the mine: thrown ahead by the hider, stepped on by the seeker walking over it
  const mines = () => a.events.filter(e => e.type === 'mine').map(e => e.mine);
  r.seeker.pos = r.near(200);
  r.hider.act('bumpmine', { yaw: 0, pitch: -60 });
  const mine = (await until('mine', () => mines()[0]));
  assert.ok(mine.pos[2] < r.spot[2] - 30 && Math.abs(mine.pos[1] - 64) < 8, `lies on the floor ahead: ${mine.pos}`);
  await sleep(1200);
  assert.equal(r.hider.launches + r.seeker.launches, 0, 'nobody on it yet');
  r.seeker.pos = [mine.pos[0] - 60, 66, mine.pos[2]];
  await sleep(100);
  r.seeker.pos = [mine.pos[0] + 60, 66, mine.pos[2]];
  await until('launched', () => r.seeker.launches === 1);
  await until('boom', () => a.events.some(e => e.type === 'boom' && e.mine === mine.id && e.who === r.seeker.id));
  assert.equal(r.hider.launches, 0);
  console.log('ok boost mine: launches who walks over it');

  // a zeus in range in a third round takes a hider out in one shot
  r.hider.close();
  await until('round over', () => r.seeker.snap.round.phase !== 'seeking');
  const c = await client(server.port, 'carol');
  clients.push(c);
  const stays = r.seeker;
  const epoch = stays.spawn.epoch;
  await until('third round', () => stays.spawn.epoch > epoch && stays.snap.round.phase === 'hiding', 10000);
  const seeker = [stays, c].find(x => role(x) === 'seeker'), hider = [stays, c].find(x => x !== seeker);
  hider.pos = [341, 66, 1015];
  await until('seeking', () => seeker.snap.round.phase === 'seeking');
  seeker.pos = [341, 66, 1115];
  seeker.yaw = 0;   // facing -Z, towards the hider
  await sleep(350);
  seeker.act('taser');
  await until('zeus tag', () => seeker.events.some(e => e.type === 'tag' && e.item === 'taser'));
  await until('counted', () => seeker.snap.players.find(p => p.id === seeker.id).tags >= 1);
  console.log('ok zeus tags at once');
  console.log('items: ok');
} finally {
  for (const c of clients) c.close();
  await server?.close();
}
