// Hide and seek referee and static server:  node server/server.js [seek_house] [--port 8000] [--lan]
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
import { HullWorld } from '../web/js/hullworld.js';
import {
  withDoors, useDoor, doorInput, breakDoor, blockDoor, pressButton, stepDoors, doorState, setDoorState,
  teleportStates, setTeleportStates, doorCentre, HIDE_SECONDS, CS_MOVEMENT, itemById, allowed, newKit, recharge, fill, spend,
  aimDir, findVictim, isBackstab, throwMine, touchesMine, KNIFE, ZEUS, SHOT, MINE, MAX_HEALTH,
  knifeHit, knifeDamage, zeusDamage, fallDamage,
} from '../web/js/house.js';
import { vec3 } from '../web/vendor/cs-movement/index.js';
import { HULL_STAND_HEIGHT, EYE_STAND } from '../web/vendor/cs-movement/player/Duck/Duck.config.js';

const WEB = fileURLToPath(new URL('../web', import.meta.url));
const TICK_MS = 50, MAX_PLAYERS = 16, MAX_SOCKETS = 64, MAX_MESSAGE = 1024, RATE = 150, BURST = 300;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};
const REWIND = 0.2, MAX_MINES = 32;   // seconds of past positions a hit may use; mines lying around at once

const readJson = (...path) => JSON.parse(readFileSync(join(WEB, ...path), 'utf8'));
const NAME = /^[a-z0-9_-]+$/;

// The map from tools/vbsp.py: web/data/<map>.json (collision, doors, buttons, teleports, hider `spawns`
// and `seekerSpawns`)
export function loadMap(name) {
  if (!NAME.test(name)) throw new Error('map name: use a-z 0-9 _ -');
  const data = readJson('data', `${name}.json`);
  const spawns = data.spawns ?? [];
  if (!spawns.length) throw new Error(`${name}: no spawns`);
  const world = withDoors(new HullWorld(data), [data]);
  return { world, spawns, seekerSpawns: data.seekerSpawns ?? [] };
}

// Sight from player to player, as { origin: {x, y, z} (feet), duck }. Only the standing and ducked
// hulls are exported, so the ray is a 32x36x32 box through the duck hull: nothing is seen through
// grates or narrow gaps. The eye is pulled down far enough for that box to stay inside its own player.
function sightline(world) {
  const mins = vec3(0, -18, 0), maxs = vec3(0, -17.99, 0);   // traces exactly at the given points
  const duckHeight = CS_MOVEMENT.duckHeight, eyeDuck = CS_MOVEMENT.eyeDuck;
  const eye = p => {
    const up = p.duck ? Math.min(eyeDuck, duckHeight - 18) : Math.min(EYE_STAND, HULL_STAND_HEIGHT - 18);
    return vec3(p.origin.x, p.origin.y + up, p.origin.z);
  };
  return (seeker, hider) => {
    const r = world.trace(eye(seeker), eye(hider), mins, maxs);
    return !r.startSolid && r.fraction >= 1;
  };
}

async function serve(map, req, res) {
  const send = (code, text, type = 'text/plain') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(text);
  };
  if (req.method !== 'GET') return send(405, 'GET only');
  let path;
  try { path = decodeURIComponent(req.url.split('?')[0]); } catch { return send(400, 'bad path'); }
  if (path === '/match') return send(200, JSON.stringify({ map }), 'application/json');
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
  map = 'seek_house', port = 8000, host = '127.0.0.1', hideTime, seekTime = 180, lobbyTime = 5, overTime = 8,
}) {
  const { world, spawns, seekerSpawns } = loadMap(map);
  const doors = world.doors ?? [];
  hideTime ??= seekerSpawns.length ? HIDE_SECONDS : 30;
  const los = sightline(world);   // not a rule any more (no tagging by touch); kept for tests and tools
  const round = createRound({ hideTime, seekTime });   // the knife and zeus tag, through damage()
  const players = new Map();     // socket -> player
  let mines = [], trips = [], nextMine = 1;   // trips: mines stepped on, going off soon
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
    p.yaw = at.yaw; p.pitch = 0; p.duck = false; p.item = 'knife'; p.da = 0; p.g = true; p.l = null;
    send(ws, { t: 'spawn', pos: at.pos, yaw: at.yaw, epoch: p.epoch });
  }

  // Doors, buttons and teleports run here as in every client (web/js/doors.js); a door whose state or goal
  // changed, and the teleports when one is switched, are sent out after each tick (sendWorld)
  const startTeleports = teleportStates(world), sent = doors.map(() => 'closed|0');
  let sentTeleports = JSON.stringify(startTeleports);
  const doorKey = d => `${d.state}|${d.goal}`;
  function sendWorld(now, ws = null) {
    doors.forEach((d, i) => {
      if (!ws && sent[i] === doorKey(d)) return;
      if (ws && d.state === 'closed' && d.pos === 0) return;
      if (!ws) sent[i] = doorKey(d);
      const message = { t: 'door', i, ...doorState(d, now) };
      if (ws) send(ws, message); else broadcast(message);
    });
    const teleports = JSON.stringify(teleportStates(world));
    if (ws) send(ws, { t: 'teleports', on: teleportStates(world) });
    else if (teleports !== sentTeleports) { sentTeleports = teleports; broadcast({ t: 'teleports', on: teleportStates(world) }); }
  }
  const userOf = p => ({ o: [p.origin.x, p.origin.y, p.origin.z], yaw: p.yaw });
  const near = (p, centre) => Math.hypot(centre[0] - p.origin.x, centre[1] - p.origin.y, centre[2] - p.origin.z) <= 250;

  function spawnAll() {
    // a new round: the map as it starts, every door shut (the seekers' gate included), breakables whole
    doors.forEach((d, i) => setDoorState(world, i, { s: 'closed', p: 0, g: 0, c: null }, clock()));
    setTeleportStates(world, startTeleports);
    for (const b of world.buttons ?? []) b.readyAt = 0;
    world.pending = [];
    world.doorEvents.length = 0;
    sendWorld(clock());
    mines = [];
    trips = [];
    broadcast({ t: 'event', type: 'clear' });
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

  // knife or zeus damage from a seeker; at no health the hider is tagged. A health shot's boost lowers it
  // (healthshot_healthboost_damage_multiplier 0.9 in Danger Zone)
  function damage(attacker, victim, amount, item, alt = false) {
    const taken = clock() < victim.boostUntil ? amount * SHOT.damageTaken : amount;
    victim.kit.health = Math.max(0, Math.round(victim.kit.health - taken));
    broadcast({ t: 'event', type: 'hit', seeker: attacker.id, hider: victim.id, item, alt });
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
    if (zeus) return damage(p, victim, zeusDamage(Math.hypot(...eye.map((v, i) => v - hit.o[i] - (i === 1 ? 36 : 0)))), item);
    const back = isBackstab([p.origin.x, p.origin.y, p.origin.z], hit.o, victim.yaw);
    knifeHit(p.kit);   // a hit makes the knife's next attack wait longer (CKnife)
    damage(p, victim, knifeDamage(p.kit, back), item, kind === 'stab');
  }

  function act(ws, p, { item, alt, yaw, pitch }) {
    if (!itemById(item) || !finite(yaw, 1e9) || !finite(pitch, 1e9) || out(p) || round.isFrozen(p.id)) return;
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
    // it clicks, and throws whoever is on it sv_bumpmine_detonate_delay later
    broadcast({ t: 'event', type: 'trip', mine: mine.id, pos: mine.pos, who: p.id });
    trips.push({ ws, p, mine, at: now + MINE.detonate });
  }
  function detonate(now) {
    for (const trip of trips.filter(t => now >= t.at)) {
      const { ws, p, mine } = trip;
      if (players.get(ws) === p && !out(p)) send(ws, { t: 'launch', id: mine.id });
      broadcast({ t: 'event', type: 'boom', mine: mine.id, pos: mine.pos, who: p.id });
    }
    trips = trips.filter(t => now < t.at);
  }

  // a hard landing, reported by the player (positions are the clients' anyway): CS:GO fall damage.
  // It never kills: a fall cannot tag anyone in hide and seek
  function fall(p, speed) {
    if (!finite(speed, 1e4) || out(p) || round.isFrozen(p.id)) return;
    const hurt = Math.round(fallDamage(Math.min(speed, 3500)));
    if (hurt <= 0) return;
    p.kit.health = Math.max(1, p.kit.health - hurt);
    broadcast({ t: 'event', type: 'fall', id: p.id, damage: hurt });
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
      sendWorld(clock(), ws);
      for (const { id, pos } of mines) send(ws, { t: 'event', type: 'mine', mine: { id, pos, path: [pos], time: 0 } });
    } else if (m?.t === 'act' && p) {
      act(ws, p, m);
    } else if (m?.t === 'fall' && p) {
      fall(p, m.speed);
    } else if ((m?.t === 'use' || m?.t === 'break' || m?.t === 'blocked') && p) {
      // +use on a door ({door: i}) or a button ({button: i}); a breakable broken ({t: 'break', i}); a moving
      // door that could not push this player ({t: 'blocked', i})
      if (round.isFrozen(p.id) || out(p)) return;
      const now = clock();
      if (m.t === 'use' && Number.isInteger(m.button)) {
        const b = world.buttons?.[m.button];
        if (b && near(p, b.centre)) pressButton(world, m.button, userOf(p), now);
        return;
      }
      const i = m.t === 'use' ? m.door ?? m.i : m.i, d = Number.isInteger(i) ? doors[i] : null;
      if (!d || d.gate || !near(p, doorCentre(d))) return;
      if (m.t === 'blocked') blockDoor(world, i);
      else if (m.t === 'break' || (d.breakable && m.open)) breakDoor(world, i);
      else useDoor(world, i, userOf(p), now);
      sendWorld(now);
    } else if (m?.t === 'state' && p) {
      if (m.epoch !== p.epoch) return;
      const { o, yaw, pitch, duck } = m;
      if (!Array.isArray(o) || o.length !== 3 || !o.every(v => finite(v)) || !finite(yaw, 1e9) || !finite(pitch, 1e9)
        || typeof duck !== 'boolean') return;
      p.yaw = yaw % 360;
      p.pitch = Math.max(-90, Math.min(90, pitch));
      p.duck = duck;
      // only drawn by others (players.js): the held item, duck amount, on the ground
      if (itemById(m.item)) p.item = m.item;
      p.da = finite(m.da) ? Math.max(0, Math.min(1, m.da)) : +duck;
      p.g = typeof m.g === 'boolean' ? m.g : true;
      p.l = finite(m.l, 1e4) ? m.l : null;
      if (round.isFrozen(p.id)) return;
      const from = [p.origin.x, p.origin.y, p.origin.z], now = clock();
      p.origin = { x: o[0], y: o[1], z: o[2] };
      p.trail = [...p.trail.filter(s => now - s.t <= REWIND), { t: now, o: [...o], duck }];
      trigger(ws, p, from);
    }
  }

  function tick(dt) {
    const list = [...players.values()];
    let events = [];
    if (active()) {
      wait = null;
      events = round.step(dt, list);   // phases and the timeout; tags are counted in damage()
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
    const now = clock();
    // the seekers' gate (func_door "PorteT", opened only by input) is shut while the hiders hide
    const gate = doors.findIndex(d => d.gate);
    if (gate >= 0) {
      const shut = round.state.phase === 'hiding', state = doors[gate].state;
      if (shut && (state === 'open' || state === 'opening')) doorInput(world, gate, 'Close', null, now);
      if (!shut && (state === 'closed' || state === 'closing')) doorInput(world, gate, 'Open', null, now);
    }
    stepDoors(world, now, dt);
    world.doorEvents.length = 0;   // sounds are the clients' business
    sendWorld(now);
    for (const e of events) broadcast({ t: 'event', ...e });
    detonate(now);
    for (const [ws, p] of players) {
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
      players: [...players.values()].map(({ id, name, origin, yaw, pitch, duck, item, da, g, l, tags, deaths }) => ({
        id, name, o: [origin.x, origin.y, origin.z], yaw, pitch, duck, item: item ?? 'knife', da: da ?? +duck, g: g ?? true,
        l: l ?? null,
        tags, deaths,
        role: roles[id] === 'seeker' ? 'seeker' : 'hider',
        out: roles[id] === 'out' || (!roles[id] && phase !== 'lobby'),   // out, or joined mid round
      })),
      round: { phase, timeLeft: Math.max(0, active() ? round.state.timeLeft : wait ?? 0) },
    };
    for (const [ws, p] of players) {
      // health and items only go to their owner
      const you = { hp: p.kit.health, stock: p.kit.stock, fill: fill(p.kit, now), boost: Math.max(0, p.boostUntil - now) };
      send(ws, { ...snap, you, hud: formatHud(round.state, p.id) });
    }
  }

  const http = createHttp((req, res) => { serve(map, req, res).catch(() => res.destroy()); });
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
      if (values[key] === undefined) return undefined;   // the map's own default
      const n = Number(values[key]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`--${key}: not a number`);
      return n;
    };
    if (positionals.length > 1) throw new Error('usage: node server/server.js [seek_house] [--port 8000] [--lan]');
    const map = positionals[0] ?? 'seek_house';
    const server = await createServer({
      map, port: number('port'), host: values.lan ? '0.0.0.0' : '127.0.0.1',
      hideTime: number('hide'), seekTime: number('seek'), lobbyTime: number('lobby'), overTime: number('over'),
    });
    console.log(`http://localhost:${server.port}/  ${map}${values.lan ? '  (open to the LAN)' : ''}`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
