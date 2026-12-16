// The hide and seek game on Seek House: CS:GO movement, items, health and HUD (rules in house.js).
// Alone (tools/serve.py) it runs the round itself, with noclip to scout. If the server answers /match,
// its map opens in PLAY mode: multiplayer (net.js), no cheats.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { convertMaterial } from './materials.js';
import { HullWorld } from './hullworld.js';
import { createHud } from './hud.js';
import { createSound, surfaceOf } from './sound.js';
import {
  withDoors, aimedDoor, teleportAt, HIDE_SECONDS, movementSettings, CS_MOVEMENT, ITEMS, itemById, allowed,
  newKit, recharge, fill, spend, clearLine, throwMine, touchesMine, launch, KNIFE, SHOT, MINE, MAX_HEALTH,
  draw as drawItem, knifeHit as knifeHitTiming, fallDamage,
} from './house.js';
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

let player = null, root = null, data = null, mapName = '', loading = false, noclip = false, bright = false;
let play = false;   // multiplayer match: no noclip, full bright, respawn or menus
let cs = false;     // the CS game (a converted Source map is loaded)
let blind = false, frozen = false;   // what the round allows right now

function applyLighting() {
  root?.traverse(o => {
    const u = o.isMesh && o.material.uniforms;
    if (!u?.lightmap.value) return;
    o.userData.lightmap ??= u.lightmap.value;
    u.lightmap.value = bright ? white : o.userData.lightmap;
  });
}

// web/data/<map>.json: collision, doors, teleports and seeker spawns (tools/vbsp.py)
async function fetchData(name) {
  const res = await fetch(`data/${name}.json`);
  if (!res.ok) throw new Error(`${name}: no collision data, run tools/vbsp.py`);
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
  if (e.code === 'KeyF' && noclip) { bright = !bright; applyLighting(); }   // scouting only: in the game F inspects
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

// ---- the map: doors, the seekers' gate and teleports (house.js) ----
let gateAt = null;   // solo: when the seekers' gate opens

function setDoor(i, open) {
  const d = player?.world.doors?.[i];
  if (!d) return;
  if (d.open !== open) sound.play(d.breakable ? 'break' : open ? 'dooropen' : 'doorclose', d.centre, 0.9);
  d.open = open;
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
  const t = teleportAt([data], player.origin);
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

// viewmodel.js; nothing in hand while that cannot be loaded
async function createView() {
  try {
    // the first-person item sounds (draw, inject, inspect) come from the animation events
    return await (await import('./viewmodel.js')).createViewModel(THREE, GLTFLoader, { sound: name => sound.play(name) });
  } catch (e) { console.warn('viewmodel', e.message); return null; }
}

const viewTeam = () => myRole() === 'hider' ? 't' : 'ct';      // hiders are T (Phoenix), seekers CT (GIGN)
const viewId = () => `${item}:${viewTeam()}`;
function syncView() {
  if (!view || viewId() === shown) return;
  shown = viewId();
  view.equip(item, viewTeam());
}

function equip(id) {
  if (id === item || !allowed(id, myRole()) || kit.stock[id] === 0) return;
  lastItem = item;
  item = id;
  held = null;
  drawItem(kit, id, now());
}

// what others hear when someone uses an item (sound script entries; the local player's draw and inject sounds
// come from the view model's animation events). The knife's world and player hits have their own sounds
const itemSound = id => ({ knife: 'Weapon_Knife.Slash', taser: 'Weapon_Taser.Single', healthshot: 'Healthshot.Prepare',
  bumpmine: 'Survival.BumpMineThrow' })[id];

function attack(alt) {
  if (!armedMap() || !player || blind || frozen || (alt && item !== 'knife')) return;
  const role = myRole(), t = now(), kind = alt ? 'stab' : 'slash';
  if (role === 'out' || !allowed(item, role) || !spend(kit, item, t, kind)) return;
  const { eye, ahead } = eyeRay();
  if (play) {
    net?.send(ownState());   // the server judges from where we are now
    net?.send({ t: 'act', item, alt, yaw: player.yaw, pitch: player.pitch });
  }
  // CS:GO plays the knife's hit sequences when its trace hits anything in reach, the miss ones otherwise
  const knifeHit = item === 'knife' && !clearLine(player.world, eye, eye.map((v, i) => v + ahead[i] * (KNIFE[kind].reach + 24)));
  view?.play(item === 'knife' ? kind : item === 'taser' ? 'fire' : 'use', { hit: knifeHit });
  // CKnife: a miss swishes (Slash), a wall rings (HitWall); a player hit is the server's 'hit' event
  if (item === 'knife') sound.play(knifeHit ? 'Weapon_Knife.HitWall' : 'Weapon_Knife.Slash');
  else if (item !== 'healthshot') sound.play(itemSound(item));
  if (knifeHit) knifeHitTiming(kit);
  if (item === 'knife') {
    // a swing breaks the breakable walls in reach
    const doors = player.world.doors, i = doors ? aimedDoor(doors, eye, ahead) : -1;
    if (i >= 0 && doors[i].breakable) {
      if (play) net?.send({ t: 'use', i, open: true });
      else setDoor(i, true);
    }
  } else if (item === 'healthshot') {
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
    // sv_bumpmine_detonate_delay: it clicks, then throws whoever is on it a moment later
    sound.play('Survival.BumpMinePreDetonate', { pos: mine.pos });
    const pos = mine.pos;
    removeMine(id);
    setTimeout(() => {
      launch(player.velocity, player.yaw);
      sound.play('Survival.BumpMineDetonate', { pos });
    }, MINE.detonate * 1000);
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

// after each movement tick: a hard landing hurts (CS:GO fall damage). In a match the server applies it
let landings = 0;
function landed() {
  if ((player.landCount ?? 0) === landings) return;
  landings = player.landCount;
  const hurt = fallDamage(player.landSpeed ?? 0);
  if (!(hurt > 0) || noclip) return;
  if (play) return void net?.send({ t: 'fall', speed: player.landSpeed });
  kit.health = Math.max(1, Math.round(kit.health - hurt));   // as on the server: a fall never kills
  sound.play('Player.FallDamage');
  board.hurt?.();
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
      sound.play('Healthshot.Success');
    }
  }
  // used up, or not for this role: back to the knife
  if (item !== 'knife' && ((kit.stock[item] === 0 && t >= kit.ready) || !allowed(item, myRole()))) equip('knife');
  if (held !== null && item === 'knife' && locked()) attack(held);   // the knife repeats while held
  // the weapon in hand and a health shot set the top speed
  const k = itemById(item).speed / 250 * (t < boostUntil ? SHOT.speed : 1);
  for (const key of ['runSpeed', 'walkSpeed', 'crouchSpeed']) player.settings[key] = CS_MOVEMENT[key] * k;
  board.status({ health: kit.health, boost: t < boostUntil });
  const role = myRole(), filled = play ? serverFill : fill(kit, t);
  board.slots(ITEMS.map(i => ({ id: i.id, name: i.name, count: i.max ? kit.stock[i.id] : undefined,
    fill: filled?.[i.id], locked: !allowed(i.id, role) })), item, viewTeam() === 't' ? 'hider' : 'seeker');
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

function place(feet, yaw) {
  const input = { ...player.input };
  player.spawn = vec3(...feet);
  player.respawn();
  Object.assign(player.input, input);
  player.yaw = yaw;
  player.pitch = 0;
}

// asked while playing the CS game, where Ctrl+W is one finger from crouch-walking
addEventListener('beforeunload', e => { if (cs && locked()) e.preventDefault(); });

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

// the hider spawns: tools/vbsp.py writes them to web/arenas/<map>.json
async function fetchSpawns(name) {
  const res = await fetch(`arenas/${name}.json`, { cache: 'no-cache' });
  if (!res.ok) throw new Error('no spawns, run tools/vbsp.py');
  return (await res.json()).spawns ?? [];
}

async function openMap(name) {
  loading = true;
  $('status').textContent = `loading ${name}…`;
  try {
    const spawns = await fetchSpawns(name);
    const { scene: model, data: mapData } = await loadMap(name);
    root = model;
    data = mapData;
    if (data.sky) scene.background = skyTexture(data.sky);
    const picture = data.sky_image;
    if (picture) new THREE.TextureLoader().loadAsync(picture).then(t => {
      t.mapping = THREE.EquirectangularReflectionMapping;
      t.colorSpace = THREE.SRGBColorSpace;
      scene.background = t;
    }).catch(() => console.warn('sky image missing:', picture));
    scene.add(root);
    applyLighting();
    cs = true;   // the only game: CS:GO on a converted Source map
    player = new PlayerController(withDoors(new HullWorld(data), [data]), movementSettings(), vec3());
    startCsGame();
    player.bindInput(canvas);
    mapName = name;
    bodies?.loadLight(name);
    const first = spawns[0];
    if (first) place(first.pos, first.yaw);
    else {   // no spawn: the middle of the map, flying
      const { a, b } = data.box;
      place([0, 1, 2].map(i => (a[i] + b[i]) / 2), 0);
      noclip = true;
    }
    $('status').textContent = name;
  } catch (e) {
    $('status').textContent = `${name}: ${e.message}`;
  }
  loading = false;
}

// ---- play mode: the server runs the round, this client moves its own player and draws the others ----
const SEND = 1 / 30;
const others = createInterpolator();
const figures = new THREE.Group();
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
import('./players.js').then(m => m.createPlayers(THREE, GLTFLoader)).then(b => {
  bodies = b;
  if (mapName) bodies.loadLight(mapName);   // the map's light for the models (light_<map>.json), if exported
}).catch(e => console.warn('players', e.message));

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
    const body = figure.userData.body;
    figure.userData.o = p.o;
    figure.position.fromArray(p.o).multiplyScalar(UNIT);
    figure.rotation.y = THREE.MathUtils.degToRad(p.yaw);
    figure.scale.y = body ? 1 : 1 - p.duck / 2;
    if (body && dt > 0) body.update(dt, p);   // velocity, feet and the CS:GO layers come from p over time
  }
}

// a line of news: CS:GO's hint text panel
function flash(text) {
  board.hint(text, 4);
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
    // seekers are CT, hiders T: each team has its own footsteps (CT_ / T_ sound entries)
    if (speed < 600) sound.player(p.id, p.o, p.g ?? Math.abs(p.o[1] - last[1]) < 3, speed, !!p.duck,
      () => surfaceAt(p.o), { team: p.role === 'hider' ? 't' : 'ct', ducked: !!p.duck });
  }
}

// what the server saw happen, in the CS game; false: not one of these
function onCsEvent(m) {
  const nameOf = id => playerNames.get(id) ?? 'someone';
  if (m.type === 'act') {
    if (m.id !== myId) sound.play(itemSound(m.item), { pos: m.pos, entity: m.id });
    byId.get(m.id)?.userData.body?.event('fire', { alt: m.alt });
  } else if (m.type === 'hit') {
    if (m.hider === myId) board.hurt();
    byId.get(m.hider)?.userData.body?.event('hurt');
    const at = m.hider === myId ? {} : { pos: heard.get(m.hider), entity: m.seeker };
    sound.play(m.item === 'taser' ? 'Weapon_Taser.Hit' : m.alt ? 'Weapon_Knife.Stab' : 'Weapon_Knife.Hit', at);
    if (m.seeker === myId && m.item === 'knife') knifeHitTiming(kit);
  } else if (m.type === 'heal') sound.play('Healthshot.Success', m.id === myId ? {} : { pos: m.pos, entity: m.id });
  else if (m.type === 'fall') {
    if (m.id === myId) board.hurt();
    sound.play('Player.FallDamage', m.id === myId ? {} : { pos: heard.get(m.id), entity: m.id });
  } else if (m.type === 'trip') sound.play('Survival.BumpMinePreDetonate', { pos: m.pos });
  else if (m.type === 'mine') addMine(m.mine.id, m.mine.pos, m.mine.path, m.mine.time);
  else if (m.type === 'boom') {
    removeMine(m.mine);
    if (m.pos && m.who !== myId) sound.play('Survival.BumpMineDetonate', { pos: m.pos });
  } else if (m.type === 'clear') clearMines();
  else if (m.type === 'tag') {
    board.kill(nameOf(m.seeker), m.item ?? 'knife', nameOf(m.hider),
      { killer: m.seeker === myId, died: m.hider === myId, attackerSide: 'seeker', victimSide: 'hider' });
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
    sound.play('Survival.BumpMineDetonate');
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
    // the round's end shows CS:GO's win panel; other news goes to the hint text
    if (m.type === 'over') board.win(m.winner);
    const text = m.type === 'over' ? '' : eventText(m, myId, id => playerNames.get(id) ?? 'someone');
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
  board.alert('disconnected, reload to rejoin', Infinity);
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
    net.send(ownState());
  }
}

// what I report: where I am, and for my third-person model the held item, duck amount and ground contact
// (l: on a ladder, the yaw that faces it)
const ownState = () => ({
  ...stateMessage(player, epoch), item, da: player.duckFrac, g: !!player.onGround,
  l: player.onLadder ? Math.atan2(player.onLadder.facing.x, player.onLadder.facing.z) * 180 / Math.PI : null,
});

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
  $('joinstatus').textContent = 'loading map…';
  await openMap(name);
  if (!player) return $('joinstatus').textContent = $('status').textContent;
  noclip = false;   // openMap turns it on for a map without a spawn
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
        player.tick(TICK);
        landed();
        if (!play && mines.size) stepOnMines();
        acc -= TICK;
      }
      const a = acc / TICK, p = player.prevPos, c = player.currPos;
      const eye = player.prevEye + (player.currEye - player.prevEye) * a;
      camera.position.set(p.x + (c.x - p.x) * a, p.y + (c.y - p.y) * a + eye, p.z + (c.z - p.z) * a).multiplyScalar(UNIT);
    }
    if (!frozen && !noclip) houseFrame();
    camera.rotation.set(THREE.MathUtils.degToRad(player.pitch), THREE.MathUtils.degToRad(player.yaw), 0);
    {
      const o = player.origin, speed = player.horizontalSpeed;
      sound.listener([o.x, o.y + player.eyeHeight, o.z], player.yaw);
      if (!frozen && !noclip) sound.player(myId ?? 0, [o.x, o.y, o.z], player.onGround, speed,
        player.ducked || !!player.input.walk, () => surfaceAt([o.x, o.y, o.z]),
        { team: viewTeam(), local: true, ducked: player.ducked, ladder: !!player.onLadder });
    }
    $('speed').textContent = noclip ? 'noclip' : '';
  }
  // the CS game has its own crosshair and HUD; the menu only shows while the mouse is free
  board.game(armedMap() && !!player && !loading);
  $('dot').hidden = cs && !noclip;
  if (cs) {
    $('menu').hidden = play || (locked() && !noclip);
    $('settings').hidden = locked() || !$('join').hidden;
    animateMines();
  }
  if (blind) return;
  renderer.render(scene, camera);
  const step = Math.min(viewClock.getDelta(), 0.1);
  if (player && !loading && armedMap() && !me?.out) {
    syncView();
    view?.render(renderer, camera.aspect, step, player.horizontalSpeed, player.onGround, { pitch: player.pitch, yaw: player.yaw });
  }
});

// for the console and for tests in a browser
window.__game = {
  get player() { return player; }, get map() { return mapName; }, get data() { return data; }, camera, scene, renderer,
  get view() { return view; }, get kit() { return kit; }, sound, equip, setDoor, place, attack,
};
// no /match (tools/serve.py): no multiplayer, play alone
const match = await fetch('match', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
if (match?.map) startPlay(match.map);
else openMap('seek_house');
