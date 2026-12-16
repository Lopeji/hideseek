// Multiplayer client, no three.js or DOM, so it runs headless (test/net.test.mjs).
// Positions are feet in game units (Y up), yaw and pitch in degrees. Times are local milliseconds.

export const DELAY = 100;        // others are drawn this far in the past: two snapshots at 20 Hz
export const SNAP_DIST = 192;    // a longer step between snapshots is a teleport (doorway, spawn), not a walk
const KEEP = 32;

const mix = (a, b, k) => a + (b - a) * k;
export const mixYaw = (a, b, k) => a + ((((b - a) % 360) + 540) % 360 - 180) * k;

// push() each snapshot's players as it arrives; sample() gives them as they were `delay` ago.
export function createInterpolator({ delay = DELAY, snapDist = SNAP_DIST } = {}) {
  let snaps = [];   // [{time, players: Map id -> player}]

  function push(players, now) {
    snaps.push({ time: now, players: new Map(players.map(p => [p.id, p])) });
    if (snaps.length > KEEP) snaps.shift();
  }

  // Only players in the newest snapshot. duck is 0..1; role, out and name are always the newest.
  function sample(now) {
    if (!snaps.length) return [];
    const at = now - delay;
    let i = snaps.length - 1;
    while (i > 0 && snaps[i].time > at) i--;
    const from = snaps[i], to = snaps[i + 1] ?? from;   // past the newest: hold, never extrapolate
    const k = to.time > from.time ? Math.min(1, Math.max(0, (at - from.time) / (to.time - from.time))) : 0;
    return [...snaps.at(-1).players.values()].map(latest => {
      let a = from.players.get(latest.id), b = to.players.get(latest.id);
      a ??= b ?? latest;
      b ??= a;
      let t = k;
      if (Math.hypot(...a.o.map((v, j) => b.o[j] - v)) > snapDist) { a = k < 1 ? a : b; b = a; t = 0; }
      return {
        id: latest.id, name: latest.name, role: latest.role, out: !!latest.out,
        o: a.o.map((v, j) => mix(v, b.o[j], t)),
        yaw: mixYaw(a.yaw, b.yaw, t),
        pitch: mix(a.pitch, b.pitch, t),
        duck: mix(+!!a.duck, +!!b.duck, t),
        // for the third-person model (players.js): held item, duck amount 0..1, on the ground
        item: latest.item,
        da: typeof a.da === 'number' ? mix(a.da, typeof b.da === 'number' ? b.da : a.da, t) : undefined,
        g: t < 0.5 ? a.g : b.g,
        l: (t < 0.5 ? a.l : b.l) ?? null,                   // on a ladder: the yaw that faces it
      };
    });
  }

  return { push, sample, clear: () => { snaps = []; } };
}

// What the server's last snapshot allows me to do. blind implies frozen.
export function restrictions(me, phase) {
  const blind = me?.role === 'seeker' && !me.out && phase === 'hiding';
  return { blind, frozen: blind || !!me?.out };
}

export const stateMessage = (player, epoch) => ({
  t: 'state',
  o: [player.origin.x, player.origin.y, player.origin.z],
  yaw: player.yaw,
  pitch: player.pitch,
  duck: !!player.ducked,
  epoch,
});

// short line for a tag or round end, '' for other events
export function eventText(event, myId, nameOf) {
  if (event.type === 'tag') {
    if (event.hider === myId) return `${nameOf(event.seeker)} tagged you!`;
    if (event.seeker === myId) return `You tagged ${nameOf(event.hider)}!`;
    return `${nameOf(event.seeker)} tagged ${nameOf(event.hider)}`;
  }
  if (event.type === 'over') return event.winner ? `Round over: ${event.winner} win` : 'Round over';
  return '';
}

export const socketUrl = ({ protocol, host }) => `${protocol === 'https:' ? 'wss' : 'ws'}://${host}/ws`;

// Joins as `name`. onMessage gets every parsed server message.
export function connect(url, name, { onMessage, onClose }, Socket = globalThis.WebSocket) {
  const socket = new Socket(url);
  const send = message => { if (socket.readyState === 1) socket.send(JSON.stringify(message)); };
  socket.onopen = () => send({ t: 'join', name });
  socket.onmessage = e => {
    let message;
    try { message = JSON.parse(e.data); } catch { return; }
    if (message) onMessage(message);
  };
  socket.onclose = () => onClose?.();
  return { send };
}
