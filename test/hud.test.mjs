import assert from 'node:assert/strict';
import { createHud } from '../web/js/hud.js';

// just enough DOM; innerHTML throws so names can never be parsed as markup
class Node {
  children = []; className = ''; textContent = ''; parent = null;
  set innerHTML(_) { throw new Error('innerHTML used'); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  replaceChildren() { this.children = []; }
  find(cls) { return [this, ...this.children.flatMap(c => c.find('*'))].filter(n => cls === '*' || n.className.split(' ').includes(cls)); }
}
const document = { head: new Node(), body: new Node(), createElement: () => new Node() };
const one = cls => document.body.find(cls)[0];
const hud = createHud(document);
assert.match(document.head.children[0].textContent, /\.hs-hidden/);

const players = [
  { id: 1, name: '<img src=x>', role: 'seeker', out: false },
  { id: 2, name: 'b', role: 'hider', out: false },
  { id: 3, name: 'c', role: 'hider', out: true },
];
hud.round({ phase: 'seeking', timeLeft: 64.2 }, players, 2);
assert.equal(one('hs-timer').textContent, 'SEEKING 1:05');
assert.equal(one('hs-role').textContent, 'You: HIDER');
assert.equal(one('hs-left').textContent, 'Hiders left: 1');
assert.deepEqual(document.body.find('hs-name').map(n => n.textContent), ['<img src=x>', 'b', 'c']);
assert.deepEqual(document.body.find('hs-state').map(n => n.textContent), ['SEEKER', 'HIDER', 'OUT']);

hud.round({ phase: 'lobby', timeLeft: 0 }, players, 2);
assert.equal(one('hs-role').textContent, '');
assert.equal(document.body.find('hs-row').length, 3);

assert.ok(one('hs-board').className.includes('hs-hidden'));
hud.scoreboard(true);
assert.ok(!one('hs-board').className.includes('hs-hidden'));
hud.scoreboard(false);
assert.ok(one('hs-board').className.includes('hs-hidden'));

for (let i = 0; i < 8; i++) hud.feed(`e${i}`);
assert.deepEqual(document.body.find('hs-line').map(n => n.textContent), ['e3', 'e4', 'e5', 'e6', 'e7']);
console.log('hud ok');
