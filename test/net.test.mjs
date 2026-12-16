// Multiplayer client logic, headless:  node test/net.test.mjs
import assert from 'node:assert/strict';
import { createInterpolator, mixYaw, restrictions, stateMessage, eventText, socketUrl, connect } from '../web/js/net.js';

const p = (id, x, extra) => ({ id, name: id, o: [x, 0, 0], yaw: 0, pitch: 0, duck: false, role: 'hider', out: false, ...extra });

{ // lerp between the bracketing snapshots, hold at both ends
  const i = createInterpolator({ delay: 100 });
  assert.deepEqual(i.sample(0), []);
  i.push([p('a', 0, { yaw: 170 })], 1000);
  i.push([p('a', 10, { yaw: -170, duck: true })], 1050);
  const mid = i.sample(1125)[0];
  assert.equal(mid.o[0], 5);
  assert.equal(mid.yaw, 180);
  assert.equal(mid.duck, 0.5);
  assert.equal(i.sample(900)[0].o[0], 0);
  assert.equal(i.sample(5000)[0].o[0], 10);
  assert.equal(mixYaw(-179, 179, 0.5), -180);
}

{ // teleports are not swept; joiners appear in place; leavers vanish; role is the newest
  const i = createInterpolator({ delay: 100 });
  i.push([p('a', 0), p('b', 0)], 0);
  i.push([p('a', 5000, { role: 'seeker' }), p('c', 70)], 50);
  const at = i.sample(125);
  assert.deepEqual(at.map(q => q.id), ['a', 'c']);
  assert.equal(at[0].o[0], 0);
  assert.equal(at[0].role, 'seeker');
  assert.equal(at[1].o[0], 70);
  assert.equal(i.sample(150)[0].o[0], 5000);
  i.clear();
  assert.deepEqual(i.sample(150), []);
}

{ // who may move and see
  assert.deepEqual(restrictions(undefined, 'hiding'), { blind: false, frozen: false });
  assert.deepEqual(restrictions(p('a', 0, { role: 'seeker' }), 'hiding'), { blind: true, frozen: true });
  assert.deepEqual(restrictions(p('a', 0, { role: 'seeker' }), 'seeking'), { blind: false, frozen: false });
  assert.deepEqual(restrictions(p('a', 0), 'hiding'), { blind: false, frozen: false });
  assert.deepEqual(restrictions(p('a', 0, { out: true }), 'seeking'), { blind: false, frozen: true });
}

{ // messages
  const player = { origin: { x: 1, y: 2, z: 3 }, yaw: 4, pitch: 5, ducked: true };
  assert.deepEqual(stateMessage(player, 7), { t: 'state', o: [1, 2, 3], yaw: 4, pitch: 5, duck: true, epoch: 7 });
  const nameOf = id => ({ 1: 'Ann', 2: 'Bo' })[id];
  assert.equal(eventText({ type: 'tag', seeker: 1, hider: 2 }, 2, nameOf), 'Ann tagged you!');
  assert.equal(eventText({ type: 'tag', seeker: 1, hider: 2 }, 1, nameOf), 'You tagged Bo!');
  assert.equal(eventText({ type: 'tag', seeker: 1, hider: 2 }, 3, nameOf), 'Ann tagged Bo');
  assert.equal(eventText({ type: 'over', winner: 'hiders' }, 1, nameOf), 'Round over: hiders win');
  assert.equal(eventText({ type: 'phase' }, 1, nameOf), '');
  assert.equal(socketUrl({ protocol: 'http:', host: 'x:8000' }), 'ws://x:8000/ws');
  assert.equal(socketUrl({ protocol: 'https:', host: 'x' }), 'wss://x/ws');
}

{ // joins on open, parses messages, ignores junk
  let socket;
  const sent = [], got = [];
  class Fake {
    constructor() { socket = this; this.readyState = 0; }
    send(text) { sent.push(JSON.parse(text)); }
  }
  const net = connect('ws://x/ws', 'Ann', { onMessage: m => got.push(m) }, Fake);
  net.send({ t: 'state' });
  assert.equal(sent.length, 0);
  socket.readyState = 1;
  socket.onopen();
  assert.deepEqual(sent, [{ t: 'join', name: 'Ann' }]);
  socket.onmessage({ data: 'junk' });
  socket.onmessage({ data: '{"t":"welcome","id":1}' });
  assert.deepEqual(got, [{ t: 'welcome', id: 1 }]);
}

console.log('net ok');
