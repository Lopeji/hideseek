// First step of the hide and seek game: run around any map with CS movement, follow the original
// level links, noclip to scout for secrets.
// With ?arena=<name> several maps are one space joined by doorways, with an editor for them (arena.js).
// If the server answers /match, its arena opens in PLAY mode: multiplayer (net.js), no editor or cheats.
// On a converted Source map it is the CS game: CS:GO movement, items, health and HUD (rules in house.js).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { convertMaterial, dyn } from './materials.js';
import { HullWorld } from './hullworld.js';
import { applyWater } from './water.js';
import { createHud } from './hud.js';
import { createSound, surfaceOf } from './sound.js';
import {
  withDoors, aimedDoor, teleportAt, HIDE_SECONDS, isCsGame, movementSettings, CS_MOVEMENT, ITEMS, itemById, allowed,
  newKit, recharge, fill, spend, clearLine, throwMine, touchesMine, launch, KNIFE, SHOT, MINE, MAX_HEALTH,
} from './house.js';
import { withConnectors } from './connectors.js';
import { buildConnectorMeshes, cutOpenings } from './connectormesh.js';
import { NAME, DOOR, layout, memberSpawn, yawInto, standOff, nearestDoor, boxOf, applyRemovals } from './arena.js';
import { createBarrierView, aimBarrier } from './barrierview.js';
import { arenaAdmin } from './arenaadmin.js';
import { connect, socketUrl, createInterpolator, restrictions, stateMessage, eventText } from './net.js';
import { PlayerController, vec3, set } from '../vendor/cs-movement/index.js';

const UNIT = 0.0254, TICK = 1 / 128, NOCLIP_SPEED = 600;
const CS_FOV = 2 * Math.atan(0.75) * 180 / Math.PI;   // CS's 90 across a 4:3 screen; three.js takes the vertical angle
const $ = id => document.getElementById(id);

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
const canvas = renderer.domElement;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(90, innerWidth / innerHeight, 0.05, 3000);
camera.rotation.order = 'YXZ';
addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });

const sound = createSound(), board = createHud(document), heard = new Map();
addEventListener('pointerdown', () => sound.unlock());
const loader = new GLTFLoader();
const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
white.needsUpdate = true;

let player = null, root = null, data = null, mapName = '', loading = false, noclip = false, armed = false, bright = false;
let play = false;   // multiplayer match: no noclip, full bright, respawn, editor or menus
let cs = false;     // the CS game (a converted Source map is loaded)
let blind = false, frozen = false;   // what the round allows right now

function dispose(obj) {
  obj.traverse(o => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    o.material.uniforms?.map.value?.dispose();
    (o.userData.lightmap ?? o.material.uniforms?.lightmap.value)?.dispose();
    o.material.dispose();
  });
}

function applyLighting() {
  root?.traverse(o => {
    const u = o.isMesh && o.material.uniforms;
    if (!u?.lightmap.value) return;
    o.userData.lightmap ??= u.lightmap.value;
    u.lightmap.value = bright ? white : o.userData.lightmap;
  });
}

// Maps are prepared in the background and kept ready, so walking through a level link is an instant swap.
const cache = new Map();      // name -> promise of {name, scene, data, world}; .ready holds it once resolved
let names = new Map();        // lower case -> file name

async function fetchData(name) {
  const res = await fetch(`data/${name}.json`);
  if (!res.ok) throw new Error(`${name}: no collision data, run tools/collision.py`);
  return res.json();
}

async function loadMap(name) {
    const [gltf, data] = await Promise.all([loader.loadAsync(`maps/${name}.glb`), fetchData(name)]);
    const lm = await gltf.parser.getDependency('texture', gltf.scene.userData.lightmapTexture);
    lm.colorSpace = THREE.NoColorSpace;
    gltf.scene.traverse(o => {
      if (!o.isMesh) return;
      o.userData.surface = surfaceOf(o.material.name);   // for footsteps, before the material is replaced
      const t = convertMaterial(o, lm);
      if (t) t.needsUpdate = true;
    });
    await renderer.compileAsync(gltf.scene, camera);
    gltf.scene.traverse(o => { const u = o.isMesh && o.material.uniforms; if (u?.map.value) renderer.initTexture(u.map.value); });
    return { scene: gltf.scene, data };
}

function prepare(name) {
  if (cache.has(name)) return cache.get(name);
  const job = (async () => {
    const { scene, data } = await loadMap(name);
    const world = new HullWorld(data);
    // build the collision grids now, not on the first step after arriving
    for (const w of [world.stand, world.duck]) w.trace(vec3(), vec3(1, 1, 1), vec3(), vec3());
    return job.ready = { name, scene, data, world };
  })();
  job.catch(() => cache.delete(name));
  cache.set(name, job);
  return job;
}

const neighbours = d => [...new Set(d.changes.map(c => names.get(c.map)).filter(Boolean))];

// one at a time, to keep memory spikes down
async function prefetch() {
  const here = mapName;
  for (const n of neighbours(data)) {
    if (mapName !== here) return;
    await prepare(n).catch(e => console.warn(n, e.message));
  }
}

function evict(keep) {
  for (const [name, job] of cache) {
    if (keep.has(name) || !job.ready) continue;
    cache.delete(name);
    dispose(job.ready.scene);
  }
}

function enter(entry, feet) {
  const previous = mapName;
  if (root) scene.remove(root);
  root = entry.scene; data = entry.data; mapName = entry.name;
  scene.add(root);
  applyLighting();
  if (!player) {
    player = new PlayerController(entry.world, movementSettings(false), feet);
    player.bindInput(canvas);
  } else {
    // keep one controller so the key and mouse listeners are bound only once
    player.world = entry.world;
    player.spawn = vec3(feet.x, feet.y, feet.z);
  }
  armed = false;   // no chain-crossing until the player has stepped out of every trigger
  history.replaceState(null, '', '#' + mapName);
  $('status').textContent = mapName;
  $('map').value = mapName;
  evict(new Set([mapName, previous, ...neighbours(data)]));
  prefetch();
}

// picked from the menu or the address: start at the map's own spawn point
async function load(name) {
  if (loading) return;
  loading = true;
  if (!cache.get(name)?.ready) $('status').textContent = `loading ${name}…`;
  try {
    const entry = await prepare(name);
    const spawn = entry.data.spawns[0] ?? { pos: [0, 0, 0], yaw: 0 };
    const feet = vec3(spawn.pos[0], spawn.pos[1] - 36, spawn.pos[2]);
    enter(entry, feet);
    const input = { ...player.input };
    player.respawn();
    Object.assign(player.input, input);
    player.yaw = spawn.yaw - 90;
    player.pitch = 0;
    noclip = entry.data.spawns.length === 0;
  } catch (e) {
    $('status').textContent = `${name}: ${e.message}`;
  }
  loading = false;
}

// Same spot relative to the shared landmark, same view and speed. Not crossed if it would end in a wall.
function cross(link, entry) {
  const here = data.landmarks[link.landmark], there = entry.data.landmarks[link.landmark], o = player.origin;
  if (!here || !there) return;
  const shift = [there[0] - here[0], there[1] - here[1], there[2] - here[2]];
  const feet = vec3(o.x + shift[0], o.y + shift[1], o.z + shift[2]);
  let up = 0;
  while (!entry.world.isPositionFree(vec3(feet.x, feet.y + up, feet.z), player.mins, player.maxs)) {
    if (++up > 18) return;
  }
  set(o, feet.x, feet.y + up, feet.z);
  for (const p of [player.prevPos, player.currPos]) set(p, p.x + shift[0], p.y + shift[1] + up, p.z + shift[2]);
  enter(entry, vec3(o.x, o.y, o.z));
}

function touching(box) {
  const { origin: o, mins, maxs } = player;
  return o.x + maxs.x > box.a[0] && o.x + mins.x < box.b[0] && o.y + maxs.y > box.a[1] && o.y + mins.y < box.b[1]
    && o.z + maxs.z > box.a[2] && o.z + mins.z < box.b[2];
}

function checkLinks() {
  const hit = data.changes.find(c => !c.useOnly && touching(c));
  if (!hit) { armed = true; return; }
  if (!armed || noclip) return;
  const target = names.get(hit.map);
  if (!target) return;
  const entry = prepare(target).ready;   // not ready yet: stay put, try again next frame
  if (entry) cross(hit, entry);
}

function fly(dt) {
  const i = player.input, yaw = THREE.MathUtils.degToRad(player.yaw), pitch = THREE.MathUtils.degToRad(player.pitch);
  const f = !!i.forward - !!i.back, s = !!i.right - !!i.left, up = !!space - !!i.duck;
  const d = NOCLIP_SPEED * (i.walk ? 2.5 : 1) * dt, o = player.origin;
  set(o, o.x + (-Math.sin(yaw) * Math.cos(pitch) * f + Math.cos(yaw) * s) * d,
    o.y + (Math.sin(pitch) * f + up) * d,
    o.z + (-Math.cos(yaw) * Math.cos(pitch) * f - Math.sin(yaw) * s) * d);
  set(player.velocity, 0, 0, 0);
}

const typing = e => e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT';
addEventListener('keydown', e => {
  if (!player || play || e.repeat || typing(e)) return;
  if (e.code === 'KeyV') noclip = !noclip;
  if (e.code === 'KeyF' && (!cs || noclip)) { bright = !bright; applyLighting(); }   // in the CS game F inspects
  if (e.code === 'KeyR' && cs && !noclip) { resetKit(); clearMines(); }
});
// the library only reads Space while it is ticking, so noclip tracks it here
let space = false;
addEventListener('keydown', e => { if (e.code === 'Space') space = true; if (e.code === 'KeyR') noclip = false; });
addEventListener('keyup', e => { if (e.code === 'Space') space = false; });
// raw mouse counts (no OS acceleration) where the browser can; sensitivity is in CS units, 0.022 deg a count
let raw = false;
const locked = () => document.pointerLockElement === canvas;
function lock() {
  if (locked()) return;
  const plain = () => { raw = false; canvas.requestPointerLock()?.catch?.(() => {}); };
  try {
    const asked = canvas.requestPointerLock({ unadjustedMovement: true });
    asked?.then(() => { raw = true; applyInput(); }, plain);   // no promise: an older browser, locked without it
  } catch { plain(); }
}
const stored = (key, fallback) => {
  try { const v = localStorage.getItem(key); return v !== null && Number.isFinite(+v) ? +v : fallback; } catch { return fallback; }
};
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private browsing */ } };
let sensitivity = stored('hs.sensitivity', CS_MOVEMENT.sensitivity);
function applyInput() {
  if (!player) return;
  player.settings.rawInput = raw;
  if (cs) player.settings.sensitivity = sensitivity;
}
canvas.addEventListener('click', lock);
document.addEventListener('pointerlockchange', () => { $('help').hidden = locked(); applyInput(); });

// ---- arena mode: every member map loaded at its offset, one collision world, doorways ----
let arena = null;                 // {name, maps, doorways, spawns}
let members = [];                 // [{name, offset, data}]
let portals = null, pendingA = null, dirty = false;
const doorSize = { ...DOOR };
const outlines = new THREE.Group();
const raycaster = new THREE.Raycaster();
const say = text => $('message').textContent = text;

function outline(end, color) {
  const w = end.width * UNIT, h = end.height * UNIT;
  const points = [[-w / 2, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]].map(([x, y]) => new THREE.Vector3(x, y, 0));
  const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color }));
  line.position.fromArray(end.pos).multiplyScalar(UNIT);
  line.rotation.y = THREE.MathUtils.degToRad(end.yaw);
  return line;
}

// ---- invisible barriers (tools/barriers.py): H shows them, G removes the aimed one, T restores ----
let barriers = null;   // the view (barrierview.js)

// the arena's collision, without the removed barriers (server/server.js does the same)
function arenaWorld(SetWorld) {
  const solid = members.map(m => ({ offset: m.offset, data: applyRemovals(m.data, m.barriers, arena.removed[m.name]) }));
  const world = withDoors(withConnectors(new SetWorld(solid), arena.connectors), members.map(m => m.data));
  world.doors?.forEach((d, i) => d.open = doorsOpen.has(i));
  return world;
}

const doorsOpen = new Set();
let gateAt = null;   // solo: when the seekers' gate opens

function setDoor(i, open) {
  const d = player?.world.doors?.[i];
  if (!d) return;
  if (d.open !== open) sound.play(d.breakable ? 'break' : open ? 'dooropen' : 'doorclose', d.centre, 0.9);
  d.open = open;
  if (open) doorsOpen.add(i); else doorsOpen.delete(i);
  root?.traverse(o => { if (o.userData.door === i) o.visible = !open; });
}

function eyeRay() {
  camera.updateMatrixWorld();
  return { eye: camera.position.toArray().map(v => v / UNIT), ahead: camera.getWorldDirection(new THREE.Vector3()).toArray() };
}

addEventListener('keydown', e => {
  if (e.code !== 'KeyE' || e.repeat || !player?.world.doors) return;
  const { eye, ahead } = eyeRay();
  const i = aimedDoor(player.world.doors, eye, ahead);
  if (i < 0 || player.world.doors[i].breakable) return;   // those only break, to the knife
  const open = !player.world.doors[i].open;
  if (play) net?.send({ t: 'use', i, open });
  else setDoor(i, open);
});

function houseFrame() {
  const doors = player.world.doors;
  if (!doors) return;
  const gate = doors.findIndex(d => d.gate);
  if (!play && gate >= 0 && !doors[gate].open) {
    gateAt ??= performance.now() + HIDE_SECONDS * 1000;
    const left = Math.ceil((gateAt - performance.now()) / 1000);
    $('status').textContent = `hide! seekers' door opens in ${left} s`;
    board.solo('HIDE', left);
    if (left <= 0) {
      setDoor(gate, true);
      $('status').textContent = "the seekers' door is open";
      board.solo('SEEKERS OUT');
      sound.event('start');
      setTimeout(() => board.solo(''), 4000);
    }
  }
  const t = teleportAt(members.map(m => m.data), player.origin);
  if (t) { place(t.pos, t.yaw); sound.play('teleport'); }
}

// ---- the CS game: first-person items, health and boost mines. Alone, this file is the referee; in a
// match the server is (server/server.js), and this only shows it at once ----
let kit = newKit(), item = 'knife', lastItem = 'knife';
let held = null;                 // attack button kept down: false primary, true secondary
let boostUntil = 0, healAt = null, thudAt = null, serverFill = null;
let view = null, shown = '';     // first-person models and which one is up
const mines = new Map();         // id -> {pos, path, born, time, armed, mesh}
let nextMine = 1;
const viewClock = new THREE.Clock();
const now = () => performance.now() / 1000;
const armedMap = () => cs && !noclip;
// null: no roles (alone, lobby, between rounds)
const myRole = () => !play || !me || (phase !== 'hiding' && phase !== 'seeking') ? null : me.out ? 'out' : me.role;

// viewmodel.js, or the simple knife while that cannot be loaded
async function createView() {
  try {
    return await (await import('./viewmodel.js')).createViewModel(THREE, GLTFLoader);
  } catch (e) { console.warn('viewmodel', e.message); }
  try {
    const knife = (await import('./knife.js')).createKnife();
    let hidden = false;
    return {
      equip: id => { hidden = !id.startsWith('knife'); },
      play: action => action === 'inspect' ? knife.inspect() : !hidden && knife.swing(action === 'stab' ? 'stab' : 'slash'),
      render: (...args) => { if (!hidden) knife.render(...args); },
    };
  } catch (e) { console.warn(e); return null; }
}

const viewId = () => item !== 'knife' ? item : myRole() === 'hider' ? 'knife_t' : 'knife_ct';
function syncView() {
  if (!view || viewId() === shown) return;
  shown = viewId();
  view.equip(shown);
}

function equip(id) {
  if (id === item || !allowed(id, myRole()) || kit.stock[id] === 0) return;
  lastItem = item;
  item = id;
  held = null;
  kit.ready = Math.max(kit.ready, now() + itemById(id).draw);
  sound.play(id === 'knife' ? 'draw' : id === 'taser' ? 'zeusdraw' : 'mine', null, 0.6);
}

const itemSound = (id, alt) => ({ knife: alt ? 'stab' : 'slash', taser: 'zeus', healthshot: 'shotprepare', bumpmine: 'mine' })[id];

function attack(alt) {
  if (!armedMap() || !player || blind || frozen || (alt && item !== 'knife')) return;
  const role = myRole(), t = now(), kind = alt ? 'stab' : 'slash';
  if (role === 'out' || !allowed(item, role) || !spend(kit, item, t, kind)) return;
  const { eye, ahead } = eyeRay();
  if (play) {
    net?.send(stateMessage(player, epoch));   // the server judges from where we are now
    net?.send({ t: 'act', item, alt, yaw: player.yaw, pitch: player.pitch });
  }
  view?.play(item === 'knife' ? kind : item === 'taser' ? 'fire' : 'use');
  sound.play(itemSound(item, alt));
  if (item === 'knife') {
    const reach = KNIFE[kind].reach + 24;
    if (!clearLine(player.world, eye, eye.map((v, i) => v + ahead[i] * reach))) sound.play('knifewall', null, 0.6);
    // a swing breaks the breakable walls in reach
    const doors = player.world.doors, i = doors ? aimedDoor(doors, eye, ahead) : -1;
    if (i >= 0 && doors[i].breakable) {
      if (play) net?.send({ t: 'use', i, open: true });
      else setDoor(i, true);
    }
  } else if (item === 'healthshot') {
    thudAt = t + SHOT.delay / 2;
    if (!play) healAt = t + SHOT.delay;
  } else if (item === 'bumpmine' && !play) {
    const flight = throwMine(player.world, eye, ahead);
    if (flight) addMine(nextMine++, flight.pos, flight.path, flight.time);
    else kit.stock.bumpmine++;
  }
}

// our own shape: a flat disc with a glowing ring and a stud
function mineModel() {
  const part = (geometry, color, y) =>
    new THREE.Mesh(geometry.translate(0, y, 0).scale(UNIT, UNIT, UNIT), new THREE.MeshBasicMaterial({ color }));
  const group = new THREE.Group();
  group.add(part(new THREE.CylinderGeometry(10, 12, 3, 20), 0x1d2429, 1.5),
    part(new THREE.TorusGeometry(7, 1, 8, 24).rotateX(Math.PI / 2), 0x35f0c8, 3.5),
    part(new THREE.ConeGeometry(3, 4, 12), 0x35f0c8, 5));
  return group;
}

function addMine(id, pos, path, time) {
  removeMine(id);
  const mesh = mineModel();
  mesh.position.fromArray(path[0] ?? pos).multiplyScalar(UNIT);
  scene.add(mesh);
  mines.set(id, { pos, path, time, born: now(), armed: now() + time + MINE.arm, mesh });
}

function removeMine(id) {
  const mine = mines.get(id);
  if (!mine) return;
  scene.remove(mine.mesh);
  mine.mesh.traverse(o => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
  mines.delete(id);
}

const clearMines = () => [...mines.keys()].forEach(removeMine);

// the thrown ones fly along their path, the lying ones blink
function animateMines() {
  const t = now();
  for (const { pos, path, time, born, armed, mesh } of mines.values()) {
    const k = time ? Math.min((t - born) / time, 1) : 1;
    mesh.position.fromArray(k < 1 ? path[Math.floor(k * (path.length - 1))] : pos).multiplyScalar(UNIT);
    mesh.children[2].visible = t < armed || (t * 3) % 1 < 0.7;
  }
}

// alone: did this tick's walk touch a mine? (in a match the server says so)
function stepOnMines() {
  const t = now(), a = player.prevPos, b = player.currPos;
  for (const [id, mine] of mines) {
    if (t < mine.armed || !touchesMine(mine.pos, [a.x, a.y, a.z], [b.x, b.y, b.z])) continue;
    launch(player.velocity, player.yaw);
    sound.play('boost');
    removeMine(id);
    return;
  }
}

function resetKit() {
  kit = newKit();
  item = lastItem = 'knife';
  held = healAt = thudAt = null;
  boostUntil = 0;
  shown = '';
}

// once a frame, before moving
function csFrame() {
  const t = now();
  if (!play) {
    recharge(kit, t);
    if (healAt !== null && t >= healAt) {
      healAt = null;
      kit.health = Math.min(MAX_HEALTH, kit.health + SHOT.heal);
      boostUntil = t + SHOT.boost;
      sound.play('shotsuccess');
    }
  }
  if (thudAt !== null && t >= thudAt) { thudAt = null; sound.play('shotthud'); }
  // used up, or not for this role: back to the knife
  if (item !== 'knife' && ((kit.stock[item] === 0 && t >= kit.ready) || !allowed(item, myRole()))) equip('knife');
  if (held !== null && item === 'knife' && locked()) attack(held);   // the knife repeats while held
  // the weapon in hand and a health shot set the top speed
  const k = itemById(item).speed / 250 * (t < boostUntil ? SHOT.speed : 1);
  for (const key of ['runSpeed', 'walkSpeed', 'crouchSpeed']) player.settings[key] = CS_MOVEMENT[key] * k;
  board.status({ health: kit.health, boost: t < boostUntil });
  const role = myRole(), filled = play ? serverFill : fill(kit, t);
  board.slots(ITEMS.map(i => ({ id: i.id, name: i.name, count: i.max ? kit.stock[i.id] : undefined,
    fill: filled?.[i.id], locked: !allowed(i.id, role) })), item);
}

addEventListener('keydown', e => {
  if (!armedMap() || typing(e)) return;
  const digit = /^Digit([1-4])$/.exec(e.code);
  if (digit || e.ctrlKey) e.preventDefault();   // crouching must not trigger browser shortcuts
  if (e.repeat) return;
  if (digit) equip(ITEMS[digit[1] - 1].id);
  else if (e.code === 'KeyQ') equip(lastItem);
  else if (e.code === 'KeyF' || e.code === 'KeyI') view?.play('inspect');
});
canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('mousedown', e => {
  if (!armedMap() || !locked() || (e.button !== 0 && e.button !== 2)) return;
  held = e.button === 2;
  attack(held);
});
addEventListener('mouseup', () => held = null);
addEventListener('blur', () => held = null);

// the surface under a spot (game units), from the material of the floor there. A raycast through the merged
// map meshes is far too slow for footsteps, so the upward faces are sorted into cells once
const CELL = 128;
let floors = null;   // "i,k" -> [{surface, t: [x, y, z] * 3}]
function buildFloors() {
  floors = new Map();
  root.updateMatrixWorld(true);
  const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  root.traverse(o => {
    const surface = o.isMesh && o.userData.surface;
    if (!surface) return;
    const at = o.geometry.attributes.position, index = o.geometry.index;
    for (let i = 0; i < (index?.count ?? at.count); i += 3) {
      const [a, b, c] = v.map((p, k) => p.fromBufferAttribute(at, index ? index.getX(i + k) : i + k).applyMatrix4(o.matrixWorld).divideScalar(UNIT));
      const up = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z);
      const nx = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y), nz = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (!(up > 0) || up < 0.7 * Math.hypot(nx, up, nz)) continue;
      const face = { surface, t: [a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z] };
      for (let x = Math.floor(Math.min(a.x, b.x, c.x) / CELL); x <= Math.floor(Math.max(a.x, b.x, c.x) / CELL); x++) {
        for (let z = Math.floor(Math.min(a.z, b.z, c.z) / CELL); z <= Math.floor(Math.max(a.z, b.z, c.z) / CELL); z++) {
          const key = `${x},${z}`;
          if (!floors.has(key)) floors.set(key, []);
          floors.get(key).push(face);
        }
      }
    }
  });
}

function surfaceAt([x, y, z]) {
  if (!floors) buildFloors();
  let best = 'concrete', height = y - 40;
  for (const { surface, t: [ax, ay, az, bx, by, bz, cx, cy, cz] } of floors.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`) ?? []) {
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d, w = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    if (!(u >= -0.001 && w >= -0.001 && u + w <= 1.001)) continue;
    const h = u * ay + w * by + (1 - u - w) * cy;
    if (h > height && h <= y + 8) { height = h; best = surface; }
  }
  return best;
}

// entering a converted Source map
function startCsGame() {
  camera.fov = CS_FOV;
  camera.updateProjectionMatrix();
  applyInput();
  buildFloors();
  sound.loop('rain', 0.16);
  createView().then(v => { view = v; shown = ''; });
}

// pause panel: sensitivity, volume, full screen
let volume = stored('hs.volume', 1);
sound.volume(volume);
$('sens').value = sensitivity;
$('volume').value = volume;
$('sens').oninput = e => {
  const v = Number(e.target.value);
  if (!(v > 0 && v <= 20)) return;
  sensitivity = v;
  store('hs.sensitivity', v);
  applyInput();
};
$('volume').oninput = e => {
  volume = Number(e.target.value);
  store('hs.volume', volume);
  sound.volume(volume);
};
// full screen also lets the page keep Ctrl+W and friends, which would otherwise close the tab mid-crouch
$('fullscreen').onclick = async e => {
  e.target.blur();
  await document.documentElement.requestFullscreen().catch(() => {});
  await navigator.keyboard?.lock?.(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyC', 'KeyQ', 'KeyE', 'KeyR', 'KeyF', 'KeyI',
    'ControlLeft', 'ShiftLeft', 'Space', 'Tab', 'Digit1', 'Digit2', 'Digit3', 'Digit4']).catch(() => {});
  lock();
};
for (const type of ['keydown', 'keyup']) $('settings').addEventListener(type, e => e.stopPropagation());

function aimedBarrier(restore) {
  const { eye, ahead } = eyeRay();
  return aimBarrier(members, eye, ahead, (m, b) => restore === null || !!arena.removed[m.name]?.includes(b.id) === restore);
}

async function toggleBarrier(restore) {
  if (!barriers?.group.visible) return say('show the invisible barriers first (H)');
  const hit = aimedBarrier(restore);
  if (!hit) return say(restore ? 'aim at a removed (green) barrier' : 'aim at an invisible (orange) barrier');
  const { member: { name }, barrier: { id } } = hit, ids = arena.removed[name] ?? [];
  arena.removed[name] = restore ? ids.filter(i => i !== id) : [...ids, id];
  if (!arena.removed[name].length) delete arena.removed[name];
  const { SetWorld } = await import('./setworld.js');
  player.world = arenaWorld(SetWorld);
  dirty = true;
  refresh();
  const prop = hit.barrier.prop ? `, it surrounds ${hit.barrier.prop}` : '';
  say((restore ? 'barrier restored' : 'barrier removed (T restores, K saves)') + prop);
}

function showBarriers() {
  if (!barriers) return;
  barriers.group.visible = !barriers.group.visible;
  const missing = members.filter(m => !m.barriers).map(m => m.name);
  say(!barriers.group.visible ? '' : missing.length ? `no barrier data for ${missing.join(', ')}: run tools/barriers.py` : 'orange: invisible barrier, green: removed');
}

function refresh() {
  for (const line of outlines.children) { line.geometry.dispose(); line.material.dispose(); }
  outlines.clear();
  for (const d of arena.doorways) outlines.add(outline(d.a, 0x33aaff), outline(d.b, 0xff9933));
  if (pendingA) outlines.add(outline(pendingA, 0x33ff66));
  for (const s of arena.spawns) outlines.add(outline({ pos: s.pos, yaw: s.yaw, width: 32, height: 72 }, 0xff33cc));
  $('counts').textContent = `${arena.doorways.length} doorways, ${arena.spawns.length} spawns · size ${doorSize.width}x${doorSize.height}`
    + (pendingA ? ' · end A placed, B places the other' : '')
    + ` · ${Object.values(arena.removed).flat().length} barriers removed` + (dirty ? ' · unsaved' : '');
}

function changed() {
  dirty = true;
  portals?.set(structuredClone(arena.doorways));
  refresh();
}

function place(feet, yaw) {
  const input = { ...player.input };
  player.spawn = vec3(...feet);
  player.respawn();
  Object.assign(player.input, input);
  player.yaw = yaw;
  player.pitch = 0;
}

function jumpTo(index) {
  const m = members[index];
  if (!m) return;
  const s = memberSpawn(arena.spawns, m.data, m.offset);
  place(s.pos, s.yaw);
  if (!s.solid) noclip = true;
  $('map').value = m.name;
}

// the wall under the crosshair, as a doorway end
function aim() {
  camera.updateMatrixWorld();
  root.updateMatrixWorld();
  raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
  const shown = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
  const hit = raycaster.intersectObject(root, true).find(h => h.face && shown(h.object));
  if (!hit) return say('nothing under the crosshair');
  const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
  if (n.dot(raycaster.ray.direction) > 0) n.negate();
  if (Math.abs(n.y) > 0.3) return say('aim at a wall, not a floor or ceiling');
  const flat = new THREE.Vector3(n.x, 0, n.z).normalize(), out = standOff([flat.x, 0, flat.z]);
  const p = hit.point.clone().divideScalar(UNIT).addScaledVector(flat, out);
  // bottom edge on the floor: find room for a standing player at or below the crosshair, then drop
  const mins = vec3(-16, 0, -16), maxs = vec3(16, 72, 16);
  let y = null;
  for (let down = 0; down <= 96 && y === null; down += 4) {
    const start = vec3(p.x, p.y - down, p.z);
    if (!player.world.isPositionFree(start, mins, maxs)) continue;
    const r = player.world.trace(start, vec3(p.x, start.y - 512, p.z), mins, maxs);
    if (r.fraction < 1) y = r.endPos.y;
  }
  const round = v => Math.round(v * 100) / 100;
  return {
    end: { pos: [round(p.x), round(y ?? p.y - doorSize.height / 2), round(p.z)], yaw: round(yawInto([flat.x, 0, flat.z])), ...doorSize },
    floating: y === null,
  };
}

function placeEnd() {
  const found = aim();
  if (!found?.end) return;
  const warn = found.floating ? ' (no floor found, check it)' : '';
  if (!pendingA) {
    pendingA = found.end;
    say('end A placed' + warn);
    return refresh();
  }
  if (Math.hypot(...pendingA.pos.map((v, i) => v - found.end.pos[i])) < 32) return say('end B is on top of end A');
  arena.doorways.push({ a: pendingA, b: found.end });
  pendingA = null;
  say('doorway added' + warn);
  changed();
}

function deleteDoor() {
  const o = player.origin, i = nearestDoor(arena.doorways, [o.x, o.y + 36, o.z], 256);
  if (i < 0) return say('no doorway within 256 units');
  arena.doorways.splice(i, 1);
  say('doorway deleted');
  changed();
}

function addSpawn() {
  const o = player.origin, round = v => Math.round(v * 100) / 100;
  if (!player.world.isPositionFree(o, vec3(-16, 0, -16), vec3(16, 72, 16))) return say('no room to stand here');
  arena.spawns.push({ pos: [round(o.x), round(o.y), round(o.z)], yaw: round(player.yaw) });
  say('spawn added (your feet, your view direction)');
  changed();
}

function deleteSpawn() {
  const o = player.origin, far = s => Math.hypot(s.pos[0] - o.x, s.pos[1] - o.y, s.pos[2] - o.z);
  const s = [...arena.spawns].sort((a, b) => far(a) - far(b))[0];
  if (!s || far(s) > 256) return say('no spawn within 256 units');
  arena.spawns.splice(arena.spawns.indexOf(s), 1);
  say('spawn deleted');
  changed();
}

async function postArena(name, value) {
  const res = await fetch('save-arena', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, ...value }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `save failed (${res.status}), use tools/serve.py`);
}

async function save() {
  const { name, maps, doorways, spawns, removed } = arena, sent = JSON.stringify([doorways, spawns, removed]);
  try {
    await postArena(name, { connectors: arena.connectors, maps, doorways, spawns, removed });
    dirty = JSON.stringify([arena.doorways, arena.spawns, arena.removed]) !== sent;
    refresh();
    say(`saved arenas/${name}.json`);
  } catch (e) { say(e.message); }
}

function size(dw, dh) {
  doorSize.width = Math.min(256, Math.max(32, doorSize.width + dw));
  doorSize.height = Math.min(256, Math.max(40, doorSize.height + dh));
  refresh();
}

const actions = {
  KeyB: placeEnd, KeyX: deleteDoor, KeyP: addSpawn, KeyO: deleteSpawn,
  KeyZ: () => { pendingA = null; say(''); refresh(); },
  BracketLeft: () => size(-8, 0), BracketRight: () => size(8, 0),
  Minus: () => size(0, -8), Equal: () => size(0, 8),
};
addEventListener('keydown', e => {
  if (play || !arena || !player || e.repeat || typing(e) || e.metaKey || e.altKey) return;
  if (cs && !noclip) return;   // in the CS game the number keys are item slots; edit in noclip
  const digit = /^Digit([1-9])$/.exec(e.code);
  if (digit) return jumpTo(digit[1] - 1);
  if (e.code === 'KeyK') return save();
  if (e.code === 'KeyH') return showBarriers();
  if (e.code === 'KeyG' || e.code === 'KeyT') return toggleBarrier(e.code === 'KeyT');
  if (!actions[e.code]) return;
  if (!noclip) return say('editing needs noclip (V)');
  actions[e.code]();
});
// asked too while playing the CS game, where Ctrl+W is one finger from crouch-walking
addEventListener('beforeunload', e => { if (dirty || (cs && locked())) e.preventDefault(); });

// a soft gradient with a few clouds, instead of a flat colour
function skyTexture(colour) {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 512;
  const g = c.getContext('2d'), fill = g.createLinearGradient(0, 0, 0, 512);
  fill.addColorStop(0, '#4f7fbd'); fill.addColorStop(0.55, colour); fill.addColorStop(1, '#dce6ee');
  g.fillStyle = fill; g.fillRect(0, 0, 1024, 512);
  for (let i = 0; i < 260; i++) {
    const x = (i * 397) % 1024, y = 40 + (i * 131) % 220, r = 14 + (i * 53) % 46;
    const puff = g.createRadialGradient(x, y, 0, x, y, r);
    puff.addColorStop(0, 'rgba(255,255,255,0.16)'); puff.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = puff; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  const t = new THREE.CanvasTexture(c);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

async function openArena(name) {
  loading = true;
  $('status').textContent = `loading arena ${name}…`;
  try {
    if (!NAME.test(name)) throw new Error('bad arena name');
    const res = await fetch(`arenas/${name}.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('no such arena');
    const json = await res.json();
    const group = new THREE.Group();
    // one at a time, to keep memory spikes down
    for (const [map, offset] of Object.entries(json.maps)) {
      $('status').textContent = `loading ${map}…`;
      const { scene: model, data: mapData } = await loadMap(map);
      model.position.fromArray(offset).multiplyScalar(UNIT);
      model.traverse(o => { if (o.userData.classname?.startsWith('func_door')) o.visible = false; });
      group.add(model);
      const found = await fetch(`data/${map}.barriers.json`, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
      members.push({ name: map, offset, data: mapData, model, barriers: found });
    }
    arena = { name, maps: json.maps, doorways: json.doorways ?? [], spawns: json.spawns ?? [], connectors: json.connectors ?? [], removed: json.removed ?? {} };
    root = group;
    const sky = members.find(m => m.data.sky)?.data.sky;
    if (sky) scene.background = skyTexture(sky);
    const picture = members.find(m => m.data.sky_image)?.data.sky_image;
    if (picture) new THREE.TextureLoader().loadAsync(picture).then(t => {
      t.mapping = THREE.EquirectangularReflectionMapping;
      t.colorSpace = THREE.SRGBColorSpace;
      scene.background = t;
    }).catch(() => console.warn('sky image missing:', picture));
    scene.add(root, outlines);
    applyLighting();
    if (arena.connectors.length) {   // corridors: holes in the maps' walls, then the corridor itself
      cutOpenings(THREE, group, arena.connectors);
      scene.add(buildConnectorMeshes(THREE, arena.connectors));
    }
    const { SetWorld } = await import('./setworld.js');
    cs = isCsGame(members.map(m => m.data));
    player = new PlayerController(arenaWorld(SetWorld), movementSettings(cs), vec3());
    if (cs) startCsGame();
    barriers = createBarrierView(THREE, members, UNIT);
    scene.add(barriers.group);
    player.bindInput(canvas);
    // the portals module is optional: without it the editor still works, doorways just do not lead anywhere
    try {
      const { Portals } = await import('./portals.js');
      portals = new Portals(renderer, scene);
      portals.set(structuredClone(arena.doorways));
      portals.onView = drawOnly;
      portals.canSee = sameMap;
    } catch (e) {
      console.warn(e);
      portals = null;
      say(`doorways inactive: ${e.message}`);
    }
    mapName = name;
    $('map').replaceChildren(...members.map((m, i) => new Option(`${i + 1}  ${m.name}`, m.name)));
    $('map').onchange = e => { jumpTo(e.target.selectedIndex); e.target.blur(); };
    const first = arena.spawns[0];
    if (first) place(first.pos, first.yaw); else jumpTo(0);
    $('editor').hidden = false;
    refresh();
    $('status').textContent = `arena ${name}`;
  } catch (e) {
    $('status').textContent = `${name}: ${e.message}`;
  }
  loading = false;
}

// draw only the map(s) the viewpoint is in: the others would cost frames and show through open sky
function inMember({ data, offset }, p) {
  const { a, b } = boxOf(data);
  return p.every((v, i) => v >= a[i] + offset[i] - 128 && v <= b[i] + offset[i] + 128);
}

function sameMap(pos, eye) {
  const here = members.filter(m => inMember(m, [eye.x, eye.y, eye.z]));
  return !here.length || here.some(m => inMember(m, pos));
}

function drawOnly(eye) {
  const inside = members.map(m => inMember(m, [eye.x, eye.y, eye.z]));
  const any = inside.includes(true);   // flying between maps in noclip: show everything
  members.forEach((m, i) => { m.model.visible = !any || inside[i]; });
  barriers?.sync();
}

// menu: open an arena, or make a new one from chosen maps
async function arenaMenu(maps) {
  const list = await fetch('arena-list').then(r => r.ok ? r.json() : []).catch(() => []);
  const current = new URLSearchParams(location.search).get('arena');
  $('arena').replaceChildren(new Option('single maps', ''), ...list.map(n => new Option(`arena: ${n}`, n)));
  $('arena').value = current ?? '';
  $('arena').onchange = e => location.assign(e.target.value ? `?arena=${encodeURIComponent(e.target.value)}` : location.pathname);

  const chosen = [];
  const show = () => {
    const filter = $('filter').value.toLowerCase();
    $('pick').replaceChildren(...maps.filter(m => m.name.toLowerCase().includes(filter) && !chosen.includes(m.name))
      .map(m => new Option(m.name, m.name)));
    $('chosen').replaceChildren(...chosen.map(n => new Option(n, n)));
  };
  arenaAdmin({ maps, list, current, fetchData, isDirty: () => dirty });
  $('filter').oninput = show;
  $('pick').onchange = () => { if ($('pick').value) chosen.push($('pick').value); show(); };
  $('chosen').onchange = () => { const i = chosen.indexOf($('chosen').value); if (i >= 0) chosen.splice(i, 1); show(); };
  // keep typing away from the game's key listeners
  for (const type of ['keydown', 'keyup']) $('new').addEventListener(type, e => e.stopPropagation());
  $('create').onclick = async () => {
    const name = $('newname').value.trim();
    try {
      if (!NAME.test(name)) throw new Error('name: use a-z 0-9 _ -');
      if (!chosen.length) throw new Error('choose at least one map');
      if (list.includes(name) && !confirm(`Replace arena ${name}? Its doorways and spawns are lost.`)) return;
      $('newstatus').textContent = 'creating…';
      const entries = [];
      for (const n of chosen) entries.push([n, await fetchData(n)]);
      await postArena(name, { maps: layout(entries), doorways: [], spawns: [] });
      location.assign(`?arena=${name}`);
    } catch (e) { $('newstatus').textContent = e.message; }
  };
  show();
}
$('save').onclick = e => { e.target.blur(); save(); };

// ---- play mode: the server runs the round, this client moves its own player and draws the others ----
const SEND = 1 / 30;
const others = createInterpolator();
const figures = new THREE.Group();   // directly in the scene: drawOnly hides map models, not these
const byId = new Map();              // id -> figure
const playerNames = new Map();       // id -> name, kept after they leave
let net = null, myId = null, me = null, phase = 'lobby', epoch = 0, spawned = null, sendIn = 0, flashTimer = 0;

// original low-poly figure, 32 wide and 72 tall in game units, feet at the origin, facing -Z
function figureParts(body, dark, face) {
  const part = (geometry, color, x, y, z = 0) => ({
    geometry: geometry.translate(x, y, z).scale(UNIT, UNIT, UNIT),
    material: new THREE.MeshBasicMaterial({ color }),
  });
  return [
    part(new THREE.BoxGeometry(9, 30, 10), dark, -6, 15), part(new THREE.BoxGeometry(9, 30, 10), dark, 6, 15),
    part(new THREE.BoxGeometry(22, 26, 14), body, 0, 43),
    part(new THREE.BoxGeometry(5, 26, 8), dark, -13.5, 42), part(new THREE.BoxGeometry(5, 26, 8), dark, 13.5, 42),
    part(new THREE.IcosahedronGeometry(8, 0), body, 0, 64),
    part(new THREE.BoxGeometry(9, 3, 3), face, 0, 65, -7),
  ];
}
const LOOKS = {
  hider: figureParts(0x56705e, 0x34443a, 0xb8c8bc),
  seeker: figureParts(0xc02a1e, 0x6e160f, 0xffd040),
};
let bodies = null;   // players.js: animated models; the figures above stand in until (unless) it loads
import('./players.js').then(m => m.createPlayers(THREE, GLTFLoader)).then(b => bodies = b)
  .catch(e => console.warn('players', e.message));

// no name tags: a seeker must not get help finding hiders
function updateFigures(now, dt) {
  const list = others.sample(now).filter(p => p.id !== myId && !p.out);
  const present = new Set(list.map(p => p.id));
  for (const [id, figure] of byId) {
    if (present.has(id)) continue;
    figures.remove(figure);
    byId.delete(id);
  }
  for (const p of list) {
    let figure = byId.get(p.id);
    if (!figure) {
      figure = new THREE.Group();
      byId.set(p.id, figure);
      figures.add(figure);
    }
    const look = `${p.role}${bodies ? '+' : ''}`;
    if (figure.userData.look !== look) {
      figure.userData.look = look;
      figure.clear();
      const body = bodies?.make(p.role === 'seeker' ? 'seeker' : 'hider') ?? null;
      figure.userData.body = body;
      if (body) figure.add(body.object3D);
      else figure.add(...(LOOKS[p.role] ?? LOOKS.hider).map(l => new THREE.Mesh(l.geometry, l.material)));
    }
    const last = figure.userData.o ?? p.o, body = figure.userData.body;
    figure.userData.o = p.o;
    figure.position.fromArray(p.o).multiplyScalar(UNIT);
    figure.rotation.y = THREE.MathUtils.degToRad(p.yaw);
    figure.scale.y = body ? 1 : 1 - p.duck / 2;
    if (body && dt > 0) {
      const speed = Math.hypot(p.o[0] - last[0], p.o[2] - last[2]) / dt;   // a jump this far is a teleport
      body.update(dt, { speed: speed < 1000 ? speed : 0, duck: p.duck, onGround: Math.abs(p.o[1] - last[1]) < 100 * dt });
    }
  }
}

// called after drawOnly for each viewpoint: a figure standing in a hidden map would show through open sky
function showFigures() {
  for (const figure of byId.values()) {
    const [x, y, z] = figure.userData.o;
    const home = members.find(({ data, offset }) => {
      const { a, b } = boxOf(data);
      return [x, y + 36, z].every((v, i) => v >= a[i] + offset[i] - 128 && v <= b[i] + offset[i] + 128);
    });
    figure.visible = !home || home.model.visible;
  }
}

function flash(text) {
  $('flash').textContent = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => $('flash').textContent = '', 4000);
}

addEventListener('keydown', () => sound.unlock());
for (const type of ['keydown', 'keyup']) addEventListener(type, e => {
  if (!(play || cs) || e.code !== 'Tab') return;
  e.preventDefault();
  board.scoreboard(type === 'keydown');
});

// footsteps of the others, judged from how far they moved since the last snapshot
function hear(players) {
  for (const p of players) {
    const last = heard.get(p.id);
    heard.set(p.id, p.o);
    if (p.id === myId || p.out || !last) continue;
    const speed = Math.hypot(p.o[0] - last[0], p.o[2] - last[2]) * 20;
    // someone went through a teleport: heard at both ends
    if (cs && phase === 'seeking' && Math.hypot(...p.o.map((v, i) => v - last[i])) > 192) {
      sound.play('teleport', last);
      sound.play('teleport', p.o);
    }
    if (speed < 600) sound.player(p.id, p.o, Math.abs(p.o[1] - last[1]) < 3, speed, p.duck || speed < 140,
      cs ? () => surfaceAt(p.o) : undefined);
  }
}

// what the server saw happen, in the CS game; false: not one of these
function onCsEvent(m) {
  const nameOf = id => playerNames.get(id) ?? 'someone';
  if (m.type === 'act') {
    if (m.id !== myId) sound.play(itemSound(m.item, m.alt), m.pos);
  } else if (m.type === 'hit') {
    if (m.hider === myId) board.hurt();
    sound.play(m.item === 'taser' ? 'zeushit' : 'knifehit', m.hider === myId ? null : heard.get(m.hider) ?? null);
  } else if (m.type === 'heal') sound.play('shotsuccess', m.id === myId ? null : m.pos);
  else if (m.type === 'mine') addMine(m.mine.id, m.mine.pos, m.mine.path, m.mine.time);
  else if (m.type === 'boom') {
    removeMine(m.mine);
    if (m.pos && m.who !== myId) sound.play('boost', m.pos);
  } else if (m.type === 'clear') clearMines();
  else if (m.type === 'tag') {
    board.kill(nameOf(m.seeker), m.item ?? 'knife', nameOf(m.hider), m.seeker === myId || m.hider === myId);
    if (m.hider === myId) flash('you were tagged: now you seek');
    sound.event('tag');
  } else return false;
  return true;
}

function onMessage(m) {
  if (m.t === 'door') {
    setDoor(m.i, m.open);
  } else if (m.t === 'welcome') {
    myId = m.id;
    flash('click to play');
  } else if (m.t === 'spawn') {
    spawned = m;   // applied in the frame loop
    resetKit();
  } else if (m.t === 'launch') {
    if (!player || frozen) return;
    launch(player.velocity, player.yaw);
    sound.play('boost');
  } else if (m.t === 'snap') {
    others.push(m.players, performance.now());
    for (const p of m.players) playerNames.set(p.id, p.name);
    me = m.players.find(p => p.id === myId) ?? null;
    phase = m.round.phase;
    if (m.you) {   // the server's count of my health and items
      kit.health = m.you.hp;
      Object.assign(kit.stock, m.you.stock);
      serverFill = m.you.fill;
      boostUntil = now() + m.you.boost;
    }
    board.round(m.round, m.players, myId);
    hear(m.players);
  } else if (m.t === 'event') {
    if (cs && onCsEvent(m)) return;
    const text = eventText(m, myId, id => playerNames.get(id) ?? 'someone');
    if (text) board.feed(text);
    if (m.type === 'tag') sound.event('tag');
    else if (m.type === 'over') sound.event('end');
    else if (m.type === 'phase' && m.phase === 'seeking') sound.event('start');
    else if (m.type === 'phase' && m.phase === 'hiding') sound.event('countdown');
  }
}

function onClose() {
  myId = me = spawned = null;
  phase = 'lobby';
  others.clear();
  clearMines();
  $('hud').textContent = 'disconnected, reload to rejoin';
}

// one frame of networking, before moving: apply a pending spawn, report where we are
function netFrame(dt) {
  if (spawned) {
    place(spawned.pos, spawned.yaw);   // resets velocity and interpolation points: no doorway is swept
    epoch = spawned.epoch;             // only now do we report positions from the new place
    spawned = null;
    acc = 0;
  }
  sendIn -= dt;
  if (myId !== null && sendIn <= 0) {
    sendIn = Math.max(0, sendIn + SEND);
    net.send(stateMessage(player, epoch));
  }
}

async function startPlay(name) {
  play = true;
  $('menu').hidden = true;
  $('join').hidden = false;
  $('nick').focus();
  // the game's key listeners would swallow W, A, S, D and friends
  for (const type of ['keydown', 'keyup']) $('join').addEventListener(type, e => e.stopPropagation());
  const nick = new Promise(resolve => $('join').onsubmit = e => {
    e.preventDefault();
    const value = $('nick').value.trim();
    if (!value) return;
    for (const control of e.target.elements) control.disabled = true;
    resolve(value);
  });
  $('joinstatus').textContent = 'loading arena…';
  await openArena(name);
  if (!player) return $('joinstatus').textContent = $('status').textContent;
  noclip = false;   // openArena turns it on for a map without a spawn
  $('editor').hidden = true;
  if (portals) portals.onView = eye => { drawOnly(eye); showFigures(); };
  scene.add(figures);
  $('joinstatus').textContent = '';
  const chosen = await nick;
  $('join').hidden = true;
  net = connect(socketUrl(location), chosen, { onMessage, onClose });
}

const clock = new THREE.Clock();
let acc = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  blind = frozen = false;
  if (play && player && !loading) {
    netFrame(dt);
    ({ blind, frozen } = restrictions(me, phase));
    updateFigures(performance.now(), dt);
  }
  $('blind').hidden = !blind;
  if (player && !loading) {
    if (cs) csFrame();
    if (frozen) {
      // no ticks at all (jump does not come through input alone); the mouse still turns the view
      acc = 0;
      set(player.velocity, 0, 0, 0);
      for (const p of [player.prevPos, player.currPos]) set(p, player.origin.x, player.origin.y, player.origin.z);
      player.wheelJumpQueued = false;
      camera.position.set(player.origin.x, player.origin.y + player.eyeHeight, player.origin.z).multiplyScalar(UNIT);
    } else if (noclip) {
      fly(dt);
      // no stale interpolation points: leaving noclip must not sweep through doorways
      for (const p of [player.prevPos, player.currPos]) set(p, player.origin.x, player.origin.y, player.origin.z);
      camera.position.set(player.origin.x, player.origin.y + player.eyeHeight, player.origin.z).multiplyScalar(UNIT);
    } else {
      acc += dt;
      while (acc >= TICK) {
        if (play) player.input.reset = false;   // R: the library would respawn
        applyWater(player, arena ? members : data, TICK);
        if (cs && !play && mines.size) stepOnMines();
        portals?.cross(player);
        acc -= TICK;
      }
      const a = acc / TICK, p = player.prevPos, c = player.currPos;
      const eye = player.prevEye + (player.currEye - player.prevEye) * a;
      camera.position.set(p.x + (c.x - p.x) * a, p.y + (c.y - p.y) * a + eye, p.z + (c.z - p.z) * a).multiplyScalar(UNIT);
      if (!arena) checkLinks();
    }
    if (arena && !frozen && !noclip) houseFrame();
    camera.rotation.set(THREE.MathUtils.degToRad(player.pitch), THREE.MathUtils.degToRad(player.yaw), 0);
    {
      const o = player.origin, speed = player.horizontalSpeed;
      sound.listener([o.x, o.y + player.eyeHeight, o.z], player.yaw);
      if (!frozen) sound.player(myId ?? 0, [o.x, o.y, o.z], player.onGround, speed, player.ducked || !!player.input.walk,
        cs && !noclip ? () => surfaceAt([o.x, o.y, o.z]) : undefined);
    }
    $('speed').textContent = noclip ? 'noclip' : cs ? '' : `${Math.round(player.horizontalSpeed)} u/s`;
  }
  // the CS game has its own crosshair and HUD; the menu only shows while the mouse is free
  board.game(armedMap() && !!player && !loading);
  $('dot').hidden = cs && !noclip;
  if (cs) {
    $('menu').hidden = play || (locked() && !noclip);
    $('settings').hidden = locked() || !$('join').hidden;
    $('editor').hidden = play || !noclip;
    animateMines();
  }
  dyn.brightness.value = bright ? 1 : 1.8;
  outlines.visible = !play && (noclip || !portals);
  if (barriers?.group.visible) barriers.paint(arena.removed, aimedBarrier(null)?.barrier);
  if (blind) return;
  if (portals) portals.render(camera);
  else renderer.render(scene, camera);
  const step = Math.min(viewClock.getDelta(), 0.1);
  if (player && !loading && armedMap() && !me?.out) {
    syncView();
    view?.render(renderer, camera.aspect, step, player.horizontalSpeed, player.onGround);
  }
});

const maps = (await (await fetch('maps/index.json', { cache: 'no-cache' })).json()).filter(m => !m.error);
$('map').replaceChildren(...maps.map(m => new Option(m.name, m.name)));
names = new Map(maps.map(m => [m.name.toLowerCase(), m.name]));
$('map').onchange = e => { load(e.target.value); e.target.blur(); };
// for the console and for tests in a browser
window.__game = {
  get player() { return player; }, get map() { return mapName; }, load, camera, scene, renderer, get portals() { return portals; },
  get view() { return view; }, get members() { return members; }, get kit() { return kit; }, sound, equip, setDoor, place, attack,
};
// no /match (tools/serve.py): no multiplayer, run around and edit as before
const match = await fetch('match', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
if (match?.arena) startPlay(match.arena);
else {
  arenaMenu(maps);
  const wanted = new URLSearchParams(location.search).get('arena');
  if (wanted !== null) openArena(wanted);
  else openArena('seek_house');
}
