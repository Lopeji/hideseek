// Hide and seek referee and static server:  node server/server.js <arena> [--port 8000] [--lan]
//                                           [--hide 30] [--seek 180] [--lobby 5] [--over 8]   (seconds)
// Rounds, tags and line of sight are decided here, and on converted Source maps also items: health,
// knife and zeus hits, health shots and boost mines. Movement is NOT: it runs in each client and its
// reported position is trusted, so this is for playing with friends, not against cheaters.
import { createServer as createHttp } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { createRound, formatHud } from '../web/js/round.js';
import { memberSpawn, applyRemovals, NAME } from '../web/js/arena.js';
import {
  withDoors, HIDE_SECONDS, isCsGame, CS_MOVEMENT, itemById, allowed, newKit, recharge, fill, spend,
  aimDir, findVictim, isBackstab, throwMine, touchesMine, KNIFE, ZEUS, SHOT, MINE, MAX_HEALTH,
} from '../web/js/house.js';
import { SetWorld } from '../web/js/setworld.js';
import { withConnectors } from '../web/js/connectors.js';
import { vec3 } from '../web/vendor/cs-movement/index.js';
import { HULL_STAND_HEIGHT, HULL_DUCK_HEIGHT, EYE_STAND, EYE_DUCK } from '../web/vendor/cs-movement/player/Duck/Duck.config.js';

const WEB = fileURLToPath(new URL('../web', import.meta.url));
const TICK_MS = 50, MAX_PLAYERS = 16, MAX_SOCKETS = 64, MAX_MESSAGE = 1024, RATE = 150, BURST = 300;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};
const REWIND = 0.2, MAX_MINES = 32;   // seconds of past positions a hit may use; mines lying around at once

const readJson = (...path) => JSON.parse(readFileSync(join(WEB, ...path), 'utf8'));

export function loadArena(name) {
  if (!NAME.test(name)) throw new Error('arena name: use a-z 0-9 _ -');
  const arena = readJson('arenas', `${name}.json`);
  const members = Object.entries(arena.maps).map(([map, offset]) => {
    if (!/^[\w-]+$/.test(map)) throw new Error(`bad map name: ${map}`);
    let data = readJson('data', `${map}.json`);
    const removed = arena.removed?.[map];
    if (removed?.length) data = applyRemovals(data, readJson('data', `${map}.barriers.json`), removed);
    return { data, offset };
  });
  if (!members.length) throw new Error('arena has no maps');
  let spawns = arena.spawns ?? [];
  if (!spawns.length) {
    const all = members.map(m => memberSpawn([], m.data, m.offset));
    spawns = all.some(s => s.solid) ? all.filter(s => s.solid) : all;
  }
  const datas = members.map(m => m.data);
  const world = withDoors(withConnectors(new SetWorld(members), arena.connectors), datas);
  return { world, spawns, seekerSpawns: datas.flatMap(d => d.seekerSpawns ?? []), cs: isCsGame(datas) };
}

// Sight from player to player, as { origin: {x, y, z} (feet), duck }. Only the standing and ducked
// hulls are exported, so the ray is a 32x36x32 box through the duck hull: nothing is seen through
// grates or narrow gaps. The eye is pulled down far enough for that box to stay inside its own player.
function sightline(world, cs) {
  const mins = vec3(0, -18, 0), maxs = vec3(0, -17.99, 0);   // traces exactly at the given points
  const duckHeight = cs ? CS_MOVEMENT.duckHeight : HULL_DUCK_HEIGHT, eyeDuck = cs ? CS_MOVEMENT.eyeDuck : EYE_DUCK;
  const eye = p => {
    const up = p.duck ? Math.min(eyeDuck, duckHeight - 18) : Math.min(EYE_STAND, HULL_STAND_HEIGHT - 18);
    return vec3(p.origin.x, p.origin.y + up, p.origin.z);
  };
  return (seeker, hider) => {
    const r = world.trace(eye(seeker), eye(hider), mins, maxs);
    return !r.startSolid && r.fraction >= 1;
  };
}

async function serve(arenaName, req, res) {
  const send = (code, text, type = 'text/plain') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(text);
  };
  if (req.method !== 'GET') return send(405, 'GET only');
  let path;
  try { path = decodeURIComponent(req.url.split('?')[0]); } catch { return send(400, 'bad path'); }
  if (path === '/match') return send(200, JSON.stringify({ arena: arenaName }), 'application/json');
  if (path.includes('\0')) return send(400, 'bad path');
  let file = resolve(WEB, '.' + path);
  const inside = relative(WEB, file);
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return send(403, 'forbidden');
  try {
    let info = await stat(file);
    if (info.isDirectory()) info = await stat(file = join(file, 'index.html'));
    if (!info.isFile()) return send(404, 'not found');
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': info.size, 'Cache-Control': 'no-cache',
    });
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  } catch {
    send(404, 'not found');
  }
}

const finite = (v, max = 1e6) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;

export async function createServer({
  arena, port = 8000, host = '127.0.0.1', hideTime, seekTime = 180, lobbyTime = 5, overTime = 8,
}) {
  const { world, spawns, seekerSpawns, cs } = loadArena(arena);
  const doors = world.doors ?? [];
  hideTime ??= seekerSpawns.length ? HIDE_SECONDS : 30;
  const los = sightline(world, cs);
  const round = createRound({ los, hideTime, seekTime, touchTag: !cs });
  const players = new Map();     // socket -> player
  let mines = [], nextMine = 1;
  const clock = () => performance.now() / 1000;
  let nextId = 1, wait = null;   // wait: seconds until the next start, in lobby or over

  const send = (ws, message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); };
  const broadcast = message => { for (const ws of players.keys()) send(ws, message); };
  const active = () => round.state.phase === 'hiding' || round.state.phase === 'seeking';

  // health, items and what is still pending go back to the start
  function reset(p) {
    Object.assign(p, { kit: newKit(), healAt: null, boostUntil: 0 });
  }

  function spawn(ws, p, at) {
    p.epoch++;
    p.trail = [];
    p.origin = { x: at.pos[0], y: at.pos[1], z: at.pos[2] };
    p.yaw = at.yaw; p.pitch = 0; p.duck = false;
    send(ws, { t: 'spawn', pos: at.pos, yaw: at.yaw, epoch: p.epoch });
  }

  // seekers together at one random spawn, hiders spread over the others
  function setDoor(i, open) {
    doors[i].open = open;
    broadcast({ t: 'door', i, open });
  }

  function spawnAll() {
    // a new round: every door shut, the seekers' gate included
    doors.forEach((d, i) => { if (d.open) setDoor(i, false); });
    mines = [];
    if (cs) broadcast({ t: 'event', type: 'clear' });
    for (const p of players.values()) reset(p);
    const order = [...spawns];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const [first, ...rest] = order;
    let n = 0;
    for (const [ws, p] of players) {
      const seeker = round.state.roles[p.id] === 'seeker';
      const gated = seeker && seekerSpawns.length ? seekerSpawns[p.id % seekerSpawns.length] : null;
      spawn(ws, p, gated ?? (seeker || !rest.length ? first : rest[n++ % rest.length]));
    }
  }

  const out = p => {
    const role = round.state.roles[p.id];
    return role === 'out' || (!role && round.state.phase !== 'lobby');
  };

  // knife or zeus damage from a seeker; at no health the hider is tagged
  function damage(attacker, victim, amount, item) {
    victim.kit.health = Math.max(0, victim.kit.health - amount);
    broadcast({ t: 'event', type: 'hit', seeker: attacker.id, hider: victim.id, item });
    if (victim.kit.health) return;
    const events = round.tag(attacker.id, victim.id);
    if (events.length) { attacker.tags++; victim.deaths++; }
    reset(victim);   // comes back as a seeker, fresh
    for (const e of events) broadcast({ t: 'event', ...e, item });
  }

  function attack(p, item, kind, dir, eye) {
    const { phase, roles } = round.state;
    if (phase !== 'seeking' || roles[p.id] !== 'seeker') return;
    // others are drawn a little in the past on the attacker's screen: recent positions count too
    const now = clock();
    const targets = [...players.values()].filter(t => t !== p && roles[t.id] === 'hider').flatMap(t =>
      [{ t: now, o: [t.origin.x, t.origin.y, t.origin.z], duck: t.duck }, ...t.trail.filter(s => now - s.t <= REWIND)]
        .map(s => ({ ...s, player: t })));
    const zeus = item === 'taser';
    const hit = findVictim(world, eye, dir, targets, zeus ? ZEUS.range : KNIFE[kind].reach, zeus ? ZEUS.margin : undefined);
    if (!hit) return;
    const victim = hit.player;
    const back = !zeus && isBackstab([p.origin.x, p.origin.y, p.origin.z], hit.o, victim.yaw);
    damage(p, victim, zeus ? ZEUS.damage : back ? KNIFE[kind].back : KNIFE[kind].damage, item);
  }

  function act(ws, p, { item, alt, yaw, pitch }) {
    if (!cs || !itemById(item) || !finite(yaw, 1e9) || !finite(pitch, 1e9) || out(p) || round.isFrozen(p.id)) return;
    if (!allowed(item, active() ? round.state.roles[p.id] : null)) return;
    const now = clock(), kind = alt ? 'stab' : 'slash';
    if (!spend(p.kit, item, now, kind, 0.1)) return;
    const { x, y, z } = p.origin;
    const dir = aimDir(yaw, Math.max(-89, Math.min(89, pitch)));
    const eye = [x, y + (p.duck ? CS_MOVEMENT.eyeDuck : EYE_STAND), z];
    broadcast({ t: 'event', type: 'act', id: p.id, item, alt: !!alt, pos: [x, y, z] });
    if (item === 'healthshot') p.healAt = now + SHOT.delay;
    else if (item === 'bumpmine') {
      const flight = throwMine(world, eye, dir);
      if (!flight) return void p.kit.stock.bumpmine++;   // thrown into nothing: keep it
      const mine = { id: nextMine++, owner: p.id, pos: flight.pos, armed: now + flight.time + MINE.arm };
      mines.push(mine);
      if (mines.length > MAX_MINES) broadcast({ t: 'event', type: 'boom', mine: mines.shift().id });
      broadcast({ t: 'event', type: 'mine', mine: { id: mine.id, pos: mine.pos, path: flight.path, time: flight.time } });
    } else attack(p, item, kind, dir, eye);
  }

  // whoever walked from `from` to where they are now may have stepped on a mine
  function trigger(ws, p, from) {
    if (!mines.length || out(p) || round.isFrozen(p.id)) return;
    const now = clock(), to = [p.origin.x, p.origin.y, p.origin.z];
    const mine = mines.find(m => now >= m.armed && touchesMine(m.pos, from, to));
    if (!mine) return;
    mines = mines.filter(m => m !== mine);
    send(ws, { t: 'launch', id: mine.id });
    broadcast({ t: 'event', type: 'boom', mine: mine.id, pos: mine.pos, who: p.id });
  }

  function receive(ws, m) {
    const p = players.get(ws);
    if (m?.t === 'join') {
      if (p || typeof m.name !== 'string') return;
      const name = m.name.replace(/\p{C}/gu, '').trim();
      if (!name || name.length > 16) return;
      if (players.size >= MAX_PLAYERS) return ws.close(1013, 'server full');
      const joined = { id: nextId++, name, epoch: 0, tags: 0, deaths: 0 };
      reset(joined);
      players.set(ws, joined);
      send(ws, { t: 'welcome', id: joined.id });
      spawn(ws, joined, spawns[Math.floor(Math.random() * spawns.length)]);
      doors.forEach((d, i) => { if (d.open) send(ws, { t: 'door', i, open: true }); });
      for (const { id, pos } of mines) send(ws, { t: 'event', type: 'mine', mine: { id, pos, path: [pos], time: 0 } });
    } else if (m?.t === 'act' && p) {
      act(ws, p, m);
    } else if (m?.t === 'use' && p) {
      const d = Number.isInteger(m.i) ? doors[m.i] : null;
      if (!d || d.gate || typeof m.open !== 'boolean' || (d.breakable && !m.open) || round.isFrozen(p.id)) return;
      if (Math.hypot(d.centre[0] - p.origin.x, d.centre[1] - p.origin.y, d.centre[2] - p.origin.z) > 250) return;
      setDoor(m.i, m.open);
    } else if (m?.t === 'state' && p) {
      if (m.epoch !== p.epoch) return;
      const { o, yaw, pitch, duck } = m;
      if (!Array.isArray(o) || o.length !== 3 || !o.every(v => finite(v)) || !finite(yaw, 1e9) || !finite(pitch, 1e9)
        || typeof duck !== 'boolean') return;
      p.yaw = yaw % 360;
      p.pitch = Math.max(-90, Math.min(90, pitch));
      p.duck = duck;
      if (round.isFrozen(p.id)) return;
      const from = [p.origin.x, p.origin.y, p.origin.z], now = clock();
      p.origin = { x: o[0], y: o[1], z: o[2] };
      if (!cs) return;
      p.trail = [...p.trail.filter(s => now - s.t <= REWIND), { t: now, o: [...o], duck }];
      trigger(ws, p, from);
    }
  }

  function tick(dt) {
    const list = [...players.values()];
    let events = [];
    if (active()) {
      wait = null;
      events = round.step(dt, list);
      for (const e of events) {   // touch tags; knife and zeus tags are counted in damage()
        if (e.type !== 'tag') continue;
        for (const p of list) { if (p.id === e.seeker) p.tags++; if (p.id === e.hider) p.deaths++; }
      }
    } else if (list.length >= 2) {
      wait ??= round.state.phase === 'over' ? overTime : lobbyTime;
      wait -= dt;
      if (wait <= 0) {
        wait = null;
        events = round.start(list);
        spawnAll();
      }
    } else {
      // too few to play: forget the last result, after it has been shown for a while
      if (round.state.phase === 'over') wait = (wait ?? overTime) - dt;
      if (round.state.phase !== 'over' || wait <= 0) {
        wait = null;
        Object.assign(round.state, { phase: 'lobby', timeLeft: 0, roles: {}, winner: null });
      }
    }
    const gate = doors.findIndex(d => d.gate);
    if (gate >= 0 && doors[gate].open === (round.state.phase === 'hiding')) setDoor(gate, round.state.phase !== 'hiding');
    for (const e of events) broadcast({ t: 'event', ...e });
    const now = clock();
    if (cs) for (const [ws, p] of players) {
      recharge(p.kit, now);
      if (p.healAt !== null && now >= p.healAt) {
        p.healAt = null;
        p.kit.health = Math.min(MAX_HEALTH, p.kit.health + SHOT.heal);
        p.boostUntil = now + SHOT.boost;
        broadcast({ t: 'event', type: 'heal', id: p.id, pos: [p.origin.x, p.origin.y, p.origin.z] });
      }
      trigger(ws, p, [p.origin.x, p.origin.y, p.origin.z]);   // a mine that armed under their feet
    }

    const { phase, roles } = round.state;
    const snap = {
      t: 'snap',
      players: [...players.values()].map(({ id, name, origin, yaw, pitch, duck, tags, deaths }) => ({
        id, name, o: [origin.x, origin.y, origin.z], yaw, pitch, duck, tags, deaths,
        role: roles[id] === 'seeker' ? 'seeker' : 'hider',
        out: roles[id] === 'out' || (!roles[id] && phase !== 'lobby'),   // out, or joined mid round
      })),
      round: { phase, timeLeft: Math.max(0, active() ? round.state.timeLeft : wait ?? 0) },
    };
    for (const [ws, p] of players) {
      // health and items only go to their owner
      const you = cs ? { hp: p.kit.health, stock: p.kit.stock, fill: fill(p.kit, now), boost: Math.max(0, p.boostUntil - now) } : undefined;
      send(ws, { ...snap, you, hud: formatHud(round.state, p.id) });
    }
  }

  const http = createHttp((req, res) => { serve(arena, req, res).catch(() => res.destroy()); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url.split('?')[0] !== '/ws' || wss.clients.size >= MAX_SOCKETS) return socket.destroy();
    // only pages served by this server may connect (no Origin header: not a browser), and one machine gets 4 sockets
    const { origin, host: asked } = req.headers, ip = req.socket.remoteAddress;
    if (origin && origin !== `http://${asked}`) return socket.destroy();
    if ([...wss.clients].filter(c => c.ip === ip).length >= 4) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
      let tokens = BURST, last = performance.now();
      ws.ip = ip;
      ws.alive = true;
      ws.on('pong', () => ws.alive = true);
      ws.on('error', () => ws.terminate());   // oversized or malformed frames end only this socket
      ws.on('close', () => {
        const p = players.get(ws);
        if (!p) return;
        players.delete(ws);
        delete round.state.roles[p.id];
      });
      ws.on('message', data => {
        const now = performance.now();
        tokens = Math.min(BURST, tokens + (now - last) / 1000 * RATE);
        last = now;
        if (tokens < 1) return;   // over the rate limit: dropped
        tokens--;
        try { receive(ws, JSON.parse(data)); } catch (e) { if (!(e instanceof SyntaxError)) console.error(e); }
      });
    });
  });

  await new Promise((done, fail) => {
    http.once('error', fail);
    http.listen(port, host, () => { http.off('error', fail); done(); });
  });
  http.on('error', e => console.error(e));

  // drop peers that vanished without closing, and ones that stopped reading
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive || ws.bufferedAmount > 1 << 20) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 5000);
  heartbeat.unref();
  let before = performance.now();
  const timer = setInterval(() => {
    const now = performance.now(), dt = (now - before) / 1000;
    before = now;
    try { tick(dt); } catch (e) { console.error(e); }
  }, TICK_MS);

  return {
    port: http.address().port,
    los,
    close() {
      clearInterval(timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      http.closeAllConnections();
      return new Promise(done => http.close(() => done()));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string', default: '8000' }, lan: { type: 'boolean', default: false },
        hide: { type: 'string' }, seek: { type: 'string', default: '180' },
        lobby: { type: 'string', default: '5' }, over: { type: 'string', default: '8' },
      },
    });
    const number = key => {
      if (values[key] === undefined) return undefined;   // the arena's own default
      const n = Number(values[key]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`--${key}: not a number`);
      return n;
    };
    if (positionals.length !== 1) throw new Error('usage: node server/server.js <arena> [--port 8000] [--lan]');
    const server = await createServer({
      arena: positionals[0], port: number('port'), host: values.lan ? '0.0.0.0' : '127.0.0.1',
      hideTime: number('hide'), seekTime: number('seek'), lobbyTime: number('lobby'), overTime: number('over'),
    });
    console.log(`http://localhost:${server.port}/  arena ${positionals[0]}${values.lan ? '  (open to the LAN)' : ''}`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
