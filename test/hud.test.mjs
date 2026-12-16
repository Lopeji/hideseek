// The HUD built from the exported Panorama files (web/ui) in a small fake DOM: panels load, the C++-style
// classes and dialog variables land where the game's CSS expects them, and names stay text.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHud, crosshairRects, crosshairColor, HUD_DEFAULTS } from '../web/js/hud.js';
import { parseXml } from '../web/js/panorama.js';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));

class ClassList {
  constructor(el) { this.el = el; }
  get set() { return new Set(this.el.className.split(/\s+/).filter(Boolean)); }
  add(...cs) { const s = this.set; cs.forEach(c => s.add(c)); this.el.className = [...s].join(' '); }
  remove(...cs) { const s = this.set; cs.forEach(c => s.delete(c)); this.el.className = [...s].join(' '); }
  contains(c) { return this.set.has(c); }
}
class Node {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.parentNode = null; this.className = ''; this.id = '';
    this.attrs = {}; this.textContent = ''; this.classList = new ClassList(this);
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
  }
  set innerHTML(_) { throw new Error('innerHTML used'); }
  get offsetWidth() { return 0; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(c) { c.parentNode?.children.splice(c.parentNode.children.indexOf(c), 1); c.parentNode = this; this.children.push(c); return c; }
  remove() { if (this.parentNode) { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } }
  replaceChildren() { for (const c of this.children) c.parentNode = null; this.children = []; }
  *all() { yield this; for (const c of this.children) yield* c.all(); }
}
const document = { head: new Node('head'), body: new Node('body'), createElement: tag => new Node(tag), defaultView: { innerWidth: 1920, innerHeight: 1080 } };
const fetchText = path => readFile(WEB + path, 'utf8');
const all = () => [...document.body.all()];
const hidden = el => el.style['--vis'] === 'none';   // panel.visible = false
const byId = (id, from = document.body) => [...from.all()].find(n => n.id === id.toLowerCase());
const byClass = (c, from = document.body) => [...from.all()].filter(n => n.classList.contains(c));
const later = s => new Promise(r => setTimeout(r, s * 1000));

// the XML reader keeps attributes and drops comments
const doc = parseXml('<root><!-- x --><Panel id="a" class="b c"><Label text="#X" /></Panel></root>');
assert.equal(doc.children[0].children[0].attrs.class, 'b c');
assert.equal(doc.children[0].children[0].children[0].tag, 'Label');

const hud = createHud(document, { fetchText, loadImage: async () => ({ width: 32, height: 32 }) });
await hud.ready;
// the style sheets went in: engine, fonts, the global sheets, and the HUD sheets scoped to their layouts
const styles = document.head.children.map(s => s.getAttribute('data-panorama'));
for (const name of ['engine', 'fonts', 'styles/csgostyles.css', 'styles/hud/hudhealtharmor.css']) assert.ok(styles.includes(name), name);
assert.match(document.head.children.find(s => s.getAttribute("data-panorama") === "styles/hud/hudhealtharmor.css").textContent, /:is\(\.hud-HA\):where\(\.l-hudhealtharmor, \.l-hudhealtharmor \*\) \{/);
for (const id of ['HudHealthArmor', 'HudTeamCounter', 'HudWeaponSelection', 'HudDeathNotice', 'HudWinPanel', 'Scoreboard']) assert.ok(byId(id), id);
assert.ok(byId('HudHealthArmor').classList.contains('hud-HA'));   // the layout's own top panel merged in
assert.ok(all().some(n => n.classList.contains('csgo-hud--cl-hud-color-11')));

// health: the label reads the dialog variable {s:health}
hud.game(true);
hud.status({ health: 100 });
const ha = byId('HudHealthArmor');
assert.ok(ha.classList.contains('hud-HA--active'));
assert.equal(byClass('hud-HA-health-label')[0].textContent, '100');
hud.status({ health: 15 });
assert.equal(byClass('hud-HA-health-label')[0].textContent, '15');
assert.ok(ha.classList.contains('hud-HA--critical'));
assert.equal(byId('HealthBar').style['--value'], '0.15');

// round: timer and avatars by side, the dead with a skull
const players = [
  { id: 1, name: '<img src=x>', role: 'seeker', out: false, tags: 2, deaths: 0 },
  { id: 2, name: 'b', role: 'hider', out: false, tags: 0, deaths: 1 },
  { id: 3, name: 'c', role: 'hider', out: true, tags: 0, deaths: 1 },
];
hud.round({ phase: 'seeking', timeLeft: 64.2 }, players, 2);
assert.equal(byId('TimerText').textContent, '1:05');
assert.equal(byId('TeamLargeCT').children.length, 1);
assert.equal(byId('TeamLargeT').children.length, 2);
assert.ok(byClass('Avatar__Skull--T').length === 1);

// item slots: rows flow upward, slot 1 made last; names and counts from the strings
hud.slots([
  { id: 'knife', name: 'Knife' }, { id: 'taser', name: 'Zeus', count: 1 },
  { id: 'healthshot', name: 'Health shot', count: 1, locked: true }, { id: 'bumpmine', name: 'Boost mine', count: 2 },
], 'taser', 'seeker');
const rows = byClass('weapon-row');
assert.equal(rows.length, 4);
assert.equal(byClass('weapon-row-number', rows[3])[0].textContent, '1');
const zeus = byClass('weapon-selection-item--selected')[0];
assert.equal(byClass('weapon-selection-item-name-text', zeus)[0].textContent, 'Zeus x27');
assert.ok(hidden(rows[1]));   // the health shot is not a seeker's
assert.equal(byClass('weapon-selection-item-count', rows[0])[0].textContent, 'x2');
assert.equal(byId('AmmoTextClip').textContent, '1');

// kill feed: names as text, my kill marked
hud.kill('<img src=x>', 'knife', 'b', { killer: false, died: true });
const notice = byClass('DeathNotice')[0];
assert.equal(byId('Attacker', notice).textContent, '<img src=x>');
assert.ok(notice.classList.contains('DeathNotice_Victim'));
assert.match(byId('Weapon', notice).style['--src'], /icons\/equipment\/knife\.svg/);

// round over
hud.win('seekers');
assert.ok(byId('HudWinPanel').classList.contains('WinPanelRoot--CTWin'));
assert.equal(byId('Title').textContent, 'Counter-Terrorists Win');
assert.equal(byId('ScoreCT').textContent, '1');

// scoreboard: hidden until Tab, then rows per side
assert.ok(hidden(byId('Scoreboard')));
hud.scoreboard(true);
assert.ok(!hidden(byId('Scoreboard')));
assert.equal(byId('players-table-CT').children.length, 1);
assert.equal(byId('players-table-TERRORIST').children.length, 2);
assert.deepEqual(byClass('sb-row__cell--name').filter(c => c.getAttribute('data-stat')).map(c => byId('name', c).textContent).sort(), ['<img src=x>', 'b', 'c']);
assert.equal(byId('label-id-sb-kills').textContent, 'K');
hud.scoreboard(false);
assert.ok(hidden(byId('Scoreboard')));

// hint and alert
hud.feed('hello');
assert.equal(byId('HintLabel').textContent, 'hello');
assert.ok(byId('HudHintText').classList.contains('hud-hint--visible'));
hud.alert('HIDE', 0.01);
assert.ok(byId('HudAlerts').classList.contains('AlertVisible'));
await later(0.05);
assert.ok(byId('HudAlerts').classList.contains('AlertHidden'));

// crosshair: the owner's (style 4, size 1, gap -4, thickness 1) at 1080 lines: 2 px arms, no gap
const rects = crosshairRects(HUD_DEFAULTS, 1080);
assert.equal(rects.length, 4);
assert.deepEqual(rects[0], { x: -3, y: -1, w: 2, h: 2 });
assert.deepEqual(crosshairColor(HUD_DEFAULTS), [255, 255, 255, 1]);
assert.equal(crosshairRects({ ...HUD_DEFAULTS, cl_crosshair_t: 1, cl_crosshairdot: 1 }, 1080).length, 4);

console.log('hud ok');
process.exit(0);
