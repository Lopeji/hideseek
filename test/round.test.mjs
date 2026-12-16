// Round rules, headless:  node test/round.test.mjs
import assert from 'node:assert/strict';
import { createRound, formatHud } from '../web/js/round.js';

const at = (id, x = 0, extra) => ({ id, origin: { x, y: 0, z: 0 }, yaw: 0, ...extra });
const tags = events => events.filter(e => e.type === 'tag');
const seeking = (players, opts) => {
  const r = createRound({ los: () => true, ...opts });
  r.start(players);
  r.step(30, players.map((p, i) => at(p.id, i * 1000))); // apart while hiding ends
  return r;
};

{ // phases, freeze, no tags while hiding, hiders win on timeout
  const players = [at('a'), at('b', 10)];
  const r = createRound({ los: () => true });
  assert.deepEqual(r.step(1, players), []);
  assert.equal(formatHud(r.state, 'a'), 'LOBBY');
  assert.deepEqual(r.start(players), [{ type: 'phase', phase: 'hiding' }]);
  assert.ok(r.isFrozen('a') && !r.isFrozen('b'));
  assert.deepEqual(r.step(29, players), []);
  assert.equal(formatHud(r.state, 'a'), 'HIDING 0:01 | You: SEEKER | Hiders: 1');
  r.step(1, [at('a'), at('b', 500)]);
  assert.equal(r.state.phase, 'seeking');
  assert.equal(r.state.timeLeft, 180);
  assert.ok(!r.isFrozen('a'));
  r.step(15, [at('a'), at('b', 500)]);
  assert.equal(formatHud(r.state, 'b'), 'SEEKING 2:45 | You: HIDER | Hiders: 1');
  assert.deepEqual(r.step(165, [at('a'), at('b', 500)]).at(-1), { type: 'over', winner: 'hiders' });
  assert.equal(formatHud(r.state, 'b'), 'HIDERS WIN | You: HIDER');
  assert.deepEqual(r.step(1, players), []);
}

{ // range, line of sight, map
  const players = [at('a'), at('b')];
  assert.equal(tags(seeking(players).step(0.1, [at('a'), at('b', 65)])).length, 0);
  assert.equal(tags(seeking(players, { los: () => false }).step(0.1, players)).length, 0);
  assert.equal(tags(seeking(players).step(0.1, [at('a', 0, { map: 'm1' }), at('b', 0, { map: 'm2' })])).length, 0);
  const r = seeking(players);
  assert.deepEqual(r.step(0.1, [at('a'), at('b', 64)])[0], { type: 'tag', seeker: 'a', hider: 'b' });
  assert.equal(r.state.winner, 'seekers');
}

{ // infection: no chain within one step, then the new seeker can tag
  const players = [at('a'), at('b', 60), at('c', 120)];
  const r = seeking(players);
  assert.deepEqual(tags(r.step(0.1, players)).map(e => e.hider), ['b']);
  assert.equal(r.state.roles.b, 'seeker');
  assert.deepEqual(tags(r.step(0.1, players)), [{ type: 'tag', seeker: 'b', hider: 'c' }]);
}

{ // out mode: a tagged player does not tag
  const players = [at('a'), at('b', 60), at('c', 120)];
  const r = seeking(players, { infect: false });
  r.step(0.1, players);
  assert.equal(r.state.roles.b, 'out');
  assert.deepEqual(tags(r.step(0.1, players)), []);
}

{ // roles rotate, infected players do not carry over
  const players = [at('b'), at('a'), at('c')];
  const r = createRound({ los: () => true });
  for (const seeker of ['a', 'b', 'c', 'a']) {
    r.start(players);
    assert.deepEqual(Object.keys(r.state.roles).filter(id => r.state.roles[id] === 'seeker'), [seeker]);
    r.step(30, players);
    assert.equal(r.state.phase, 'over');
  }
}

{ // leavers do not stall a round
  const players = [at('a'), at('b', 1000)];
  const r = seeking(players);
  r.step(0.1, [players[0]]);
  assert.equal(r.state.winner, 'seekers');
  assert.deepEqual(createRound({ los: () => true }).start([at('a')]), []);
}

console.log('round: ok');
