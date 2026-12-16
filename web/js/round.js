// Hide and seek round rules. No DOM, no three.js, no clock: the caller passes in time and players,
// so the same code serves local bots or a network host. `state` is plain JSON and can be sent as is.
// Players: { id, origin: {x, y, z} (game units, Y up), yaw, map? }.
// The caller enforces the hiding phase: check isFrozen(id) before moving or drawing a seeker's view.

export function createRound({
  los,                 // (seeker, hider) => boolean, required
  hideTime = 30,
  seekTime = 180,
  tagRadius = 64,
  infect = true,       // false: tagged hiders are out
  seekers = 1,
  touchTag = true,     // false: getting close does nothing, the caller reports kills with tag()
} = {}) {
  const state = { phase: 'lobby', timeLeft: 0, round: 0, roles: {}, winner: null };

  function enter(phase, timeLeft, events) {
    state.phase = phase;
    state.timeLeft = timeLeft;
    events.push({ type: 'phase', phase });
  }

  // Starts a round from lobby or over; each start moves the seeker role along the id order.
  function start(players) {
    if ((state.phase !== 'lobby' && state.phase !== 'over') || players.length < 2) return [];
    const ids = players.map(p => p.id).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
    const count = Math.min(seekers, ids.length - 1);
    const first = state.round * count;
    state.roles = Object.fromEntries(ids.map(id => [id, 'hider']));
    for (let i = 0; i < count; i++) state.roles[ids[(first + i) % ids.length]] = 'seeker';
    state.round++;
    state.winner = null;
    const events = [];
    enter('hiding', hideTime, events);
    return events;
  }

  function finish(winner, events) {
    state.winner = winner;
    enter('over', 0, events);
    events.push({ type: 'over', winner });
  }

  // Players who joined mid round have no role and are ignored until the next start.
  const withRole = (players, role) => players.filter(p => state.roles[p.id] === role);

  const canTag = (s, h) =>
    s.map === h.map &&
    Math.hypot(s.origin.x - h.origin.x, s.origin.y - h.origin.y, s.origin.z - h.origin.z) <= tagRadius &&
    los(s, h);

  function step(dt, players) {
    const events = [];
    if (state.phase !== 'hiding' && state.phase !== 'seeking') return events;

    // everyone on one side has left
    if (!withRole(players, 'hider').length) { finish('seekers', events); return events; }
    if (!withRole(players, 'seeker').length) { finish('hiders', events); return events; }

    state.timeLeft -= dt;
    if (state.phase === 'hiding') {
      if (state.timeLeft > 0) return events;
      enter('seeking', seekTime + state.timeLeft, events);
    }

    // both lists are taken before tagging, so a newly infected player cannot tag in the same step
    const hunting = touchTag ? withRole(players, 'seeker') : [];
    const hiding = withRole(players, 'hider');
    let left = hiding.length;
    for (const h of hiding) {
      const s = hunting.find(s => canTag(s, h));
      if (!s) continue;
      state.roles[h.id] = infect ? 'seeker' : 'out';
      left--;
      events.push({ type: 'tag', seeker: s.id, hider: h.id });
    }

    // a tag in the last step beats the timeout
    if (!left) finish('seekers', events);
    else if (state.timeLeft <= 0) finish('hiders', events);
    return events;
  }

  // a seeker brought a hider down (knife, zeus)
  function tag(seeker, hider) {
    const events = [];
    if (state.phase !== 'seeking' || state.roles[seeker] !== 'seeker' || state.roles[hider] !== 'hider') return events;
    state.roles[hider] = infect ? 'seeker' : 'out';
    events.push({ type: 'tag', seeker, hider });
    if (!Object.values(state.roles).includes('hider')) finish('seekers', events);
    return events;
  }

  const isFrozen = id => state.phase === 'hiding' && state.roles[id] === 'seeker'; // also means blind

  return { state, start, step, tag, isFrozen };
}

export function formatHud({ phase, timeLeft, roles, winner }, myId) {
  if (phase === 'lobby') return 'LOBBY';
  const role = (roles[myId] ?? 'spectator').toUpperCase();
  if (phase === 'over') return `${winner.toUpperCase()} WIN | You: ${role}`;
  const s = Math.max(0, Math.ceil(timeLeft));
  const left = Object.values(roles).filter(r => r === 'hider').length;
  return `${phase.toUpperCase()} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} | You: ${role} | Hiders: ${left}`;
}
