// Round rules, headless:  node test/round.test.mjs
import assert from 'node:assert/strict';
import { createRound, formatHud } from '../web/js/round.js';

const at = id => ({ id });
const tags = events => events.filter(e => e.type === 'tag');
const seeking = (players, opts) => {
  const r = createRound(opts);
  r.start(players);
  r.step(30, players);   // the head start is over
  return r;
};

{ // phases, freeze, no tags while hiding, hiders win on timeout
  const players = [at('a'), at('b')];
  const r = createRound();
  assert.deepEqual(r.step(1, players), []);
  assert.equal(formatHud(r.state, 'a'), 'LOBBY');
  assert.deepEqual(r.start(players), [{ type: 'phase', phase: 'hiding' }]);
  assert.ok(r.isFrozen('a') && !r.isFrozen('b'));
  assert.deepEqual(r.step(29, players), []);
  assert.deepEqual(r.tag('a', 'b'), [], 'no tags while hiding');
  assert.equal(formatHud(r.state, 'a'), 'HIDING 0:01 | You: SEEKER | Hiders: 1');
  r.step(1, players);
  assert.equal(r.state.phase, 'seeking');
  assert.equal(r.state.timeLeft, 180);
  assert.ok(!r.isFrozen('a'));
  r.step(15, players);
  assert.equal(formatHud(r.state, 'b'), 'SEEKING 2:45 | You: HIDER | Hiders: 1');
  assert.deepEqual(r.step(165, players).at(-1), { type: 'over', winner: 'hiders' });
  assert.equal(formatHud(r.state, 'b'), 'HIDERS WIN | You: HIDER');
  assert.deepEqual(r.step(1, players), []);
}

{ // the 60 s head start of this game is the caller's hideTime
  const r = createRound({ hideTime: 60 });
  r.start([at('a'), at('b')]);
  r.step(59.9, [at('a'), at('b')]);
  assert.equal(r.state.phase, 'hiding');
  r.step(0.2, [at('a'), at('b')]);
  assert.equal(r.state.phase, 'seeking');
}

{ // no tagging by touch: standing on each other does nothing; only tag() does
  const players = [at('a'), at('b')];
  const r = seeking(players);
  for (let i = 0; i < 50; i++) assert.equal(tags(r.step(0.1, players)).length, 0);
  assert.deepEqual(r.tag('b', 'a'), [], 'a hider cannot tag');
  assert.deepEqual(r.tag('a', 'b'), [{ type: 'tag', seeker: 'a', hider: 'b' }, { type: 'phase', phase: 'over' },
    { type: 'over', winner: 'seekers' }]);
  assert.equal(r.state.winner, 'seekers');
}

{ // infection: the tagged hider seeks, and can tag the next one
  const players = [at('a'), at('b'), at('c')];
  const r = seeking(players);
  assert.deepEqual(tags(r.tag('a', 'b')).map(e => e.hider), ['b']);
  assert.equal(r.state.roles.b, 'seeker');
  assert.equal(r.state.phase, 'seeking');
  assert.deepEqual(tags(r.tag('b', 'c')), [{ type: 'tag', seeker: 'b', hider: 'c' }]);
  assert.equal(r.state.winner, 'seekers');
}

{ // out mode: a tagged player does not tag
  const players = [at('a'), at('b'), at('c')];
  const r = seeking(players, { infect: false });
  r.tag('a', 'b');
  assert.equal(r.state.roles.b, 'out');
  assert.deepEqual(r.tag('b', 'c'), []);
}

{ // roles rotate, infected players do not carry over
  const players = [at('b'), at('a'), at('c')];
  const r = createRound();
  for (const seeker of ['a', 'b', 'c', 'a']) {
    r.start(players);
    assert.deepEqual(Object.keys(r.state.roles).filter(id => r.state.roles[id] === 'seeker'), [seeker]);
    r.step(30, players);
    r.step(180, players);
    assert.equal(r.state.phase, 'over');
  }
}

{ // leavers do not stall a round
  const players = [at('a'), at('b')];
  const r = seeking(players);
  r.step(0.1, [players[0]]);
  assert.equal(r.state.winner, 'seekers');
  assert.deepEqual(createRound().start([at('a')]), []);
}

console.log('round: ok');
