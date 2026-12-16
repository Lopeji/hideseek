// Heads-up display: timer and alive counts, kill feed and scoreboard; in the CS game also the crosshair,
// health and item slots. Our own design and icons (web/icons).
// Player names are untrusted: everything goes into the page through textContent only.
const FEED_MAX = 5, FEED_MS = 6000;
const CSS = `
.hs-top, .hs-feed, .hs-board, .hs-vitals, .hs-slots, .hs-cross, .hs-shade { position: fixed; pointer-events: none; color: #fff; font: 16px system-ui, sans-serif; text-shadow: 0 1px 3px #000; }
.hs-top { top: 10px; left: 50%; transform: translateX(-50%); text-align: center; white-space: nowrap; }
.hs-clock { display: flex; gap: 8px; align-items: center; justify-content: center; }
.hs-timer { font-size: 26px; font-weight: 700; font-variant-numeric: tabular-nums; padding: 0 12px; }
.hs-timer:not(:empty) { background: rgba(10,14,18,.6); border-radius: 4px; }
.hs-count { font-size: 22px; font-weight: 700; min-width: 30px; padding: 2px 6px; border-radius: 4px; }
.hs-count:empty { display: none; }
.hs-seekers { background: rgba(196,62,30,.75); }
.hs-hiders { background: rgba(24,128,132,.75); }
.hs-role, .hs-left { font-size: 14px; }
.hs-feed { top: 10px; right: 10px; text-align: right; font-size: 14px; }
.hs-line { margin-bottom: 4px; }
.hs-kill { display: flex; gap: 8px; justify-content: flex-end; align-items: center; background: rgba(10,14,18,.6); padding: 3px 10px; border-radius: 3px; }
.hs-kill.hs-mine { box-shadow: 0 0 0 2px #7ff0c0; }
.hs-icon { display: inline-block; width: 40px; height: 20px; background: currentColor; -webkit-mask: center / contain no-repeat; mask: center / contain no-repeat; }
.hs-knife { -webkit-mask-image: url(icons/knife.svg); mask-image: url(icons/knife.svg); }
.hs-taser { -webkit-mask-image: url(icons/taser.svg); mask-image: url(icons/taser.svg); }
.hs-healthshot { -webkit-mask-image: url(icons/healthshot.svg); mask-image: url(icons/healthshot.svg); }
.hs-bumpmine { -webkit-mask-image: url(icons/bumpmine.svg); mask-image: url(icons/bumpmine.svg); }
.hs-vitals { left: 24px; bottom: 22px; width: 200px; }
.hs-caption { font-size: 11px; letter-spacing: .18em; opacity: .75; }
.hs-hp { font-size: 46px; line-height: 1; font-weight: 700; font-variant-numeric: tabular-nums; }
.hs-bar { height: 5px; margin-top: 4px; background: rgba(0,0,0,.55); }
.hs-barfill { height: 100%; width: 100%; background: #7ff0c0; }
.hs-low .hs-hp { color: #ff6b4a; }
.hs-low .hs-barfill { background: #ff6b4a; }
.hs-slots { right: 20px; bottom: 20px; display: flex; gap: 6px; }
.hs-slot { position: relative; width: 84px; padding: 6px 0 4px; text-align: center; background: rgba(10,14,18,.45); border-bottom: 3px solid transparent; opacity: .65; }
.hs-slot.hs-active { opacity: 1; background: rgba(10,14,18,.75); border-bottom-color: #7ff0c0; }
.hs-slot.hs-empty .hs-icon, .hs-slot.hs-locked .hs-icon { opacity: .3; }
.hs-slot.hs-locked { opacity: .3; }
.hs-key { position: absolute; left: 5px; top: 2px; font-size: 12px; opacity: .7; }
.hs-num { position: absolute; right: 5px; top: 2px; font-size: 13px; font-weight: 700; }
.hs-label { font-size: 11px; }
.hs-slot .hs-bar { height: 3px; margin: 3px 6px 0; }
.hs-cross { left: 50%; top: 50%; width: 0; height: 0; }
.hs-arm { position: absolute; background: #5dff7a; box-shadow: 0 0 0 1px rgba(0,0,0,.85); }
.hs-up { left: -1px; top: -9px; width: 2px; height: 5px; }
.hs-down { left: -1px; top: 4px; width: 2px; height: 5px; }
.hs-west { top: -1px; left: -9px; height: 2px; width: 5px; }
.hs-east { top: -1px; left: 4px; height: 2px; width: 5px; }
.hs-shade { inset: 0; opacity: 0; transition: opacity .35s; }
.hs-hurt { box-shadow: inset 0 0 130px 30px rgba(220,30,10,.85); }
.hs-boost { box-shadow: inset 0 0 110px 14px rgba(60,230,190,.45); }
.hs-shade.hs-on { opacity: 1; transition: none; }
.hs-board { top: 18%; left: 50%; transform: translateX(-50%); min-width: 420px; padding: 12px; background: rgba(8,11,15,.85); border-top: 3px solid #7ff0c0; }
.hs-head, .hs-row { display: grid; grid-template-columns: 1fr 90px 60px 60px; gap: 12px; padding: 2px 4px; }
.hs-head { font-size: 11px; letter-spacing: .14em; opacity: .65; }
.hs-me { color: #fd5; }
.hs-hidden { display: none !important; }
`;

export function createHud(document) {
  const el = (parent, className, text = '') => {
    const node = document.createElement('div');
    node.className = className;
    node.textContent = text;
    parent.appendChild(node);
    return node;
  };
  const show = (node, base, visible) => { node.className = visible ? base : `${base} hs-hidden`; };
  const width = (node, part) => { if (node.style) node.style.width = `${Math.round(part * 100)}%`; };
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const hurtShade = el(document.body, 'hs-shade hs-hurt'), boostShade = el(document.body, 'hs-shade hs-boost');
  const top = el(document.body, 'hs-top');
  const clock = el(top, 'hs-clock');
  const seekers = el(clock, 'hs-count hs-seekers'), timer = el(clock, 'hs-timer'), hiders = el(clock, 'hs-count hs-hiders');
  const role = el(top, 'hs-role'), left = el(top, 'hs-left');
  const log = el(document.body, 'hs-feed');
  const board = el(document.body, 'hs-board hs-hidden');

  const cross = el(document.body, 'hs-cross hs-hidden');
  for (const side of ['up', 'down', 'west', 'east']) el(cross, `hs-arm hs-${side}`);
  const vitals = el(document.body, 'hs-vitals hs-hidden');
  el(vitals, 'hs-caption', 'HEALTH');
  const hp = el(vitals, 'hs-hp', '100');
  const hpFill = el(el(vitals, 'hs-bar'), 'hs-barfill');
  const bar = el(document.body, 'hs-slots hs-hidden');
  const slots = [];   // made on first use: {box, num, name, fill}

  const roleOf = p => p.out ? 'OUT' : p.role === 'seeker' ? 'SEEKER' : 'HIDER';
  const time = seconds => {
    const s = Math.max(0, Math.ceil(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  function rows(players, myId, phase) {
    board.replaceChildren();
    const head = el(board, 'hs-head');
    for (const title of ['PLAYER', 'ROLE', 'TAGS', 'DEATHS']) el(head, 'hs-col', title);
    for (const p of players) {
      const row = el(board, p.id === myId ? 'hs-row hs-me' : 'hs-row');
      el(row, 'hs-name', p.name);
      el(row, 'hs-state', phase === 'lobby' ? '' : roleOf(p));
      el(row, 'hs-col', String(p.tags ?? 0));
      el(row, 'hs-col', String(p.deaths ?? 0));
    }
  }

  function line(className, text) {
    const node = el(log, className, text);
    while (log.children.length > FEED_MAX) log.children[0].remove();
    const t = setTimeout(() => node.remove(), FEED_MS);
    t?.unref?.();   // Node: do not keep tests alive
    return node;
  }

  let crossOn = false, gameOn = false, hpShown = 100, boosted = false, drawn = '', hurtTimer = 0;

  return {
    round({ phase, timeLeft }, players, myId) {
      timer.textContent = `${phase.toUpperCase()} ${time(timeLeft)}`;
      const me = players.find(p => p.id === myId);
      // no roles are dealt in the lobby
      role.textContent = me && phase !== 'lobby' ? `You: ${roleOf(me)}` : '';
      const alive = side => players.filter(p => p.role === side && !p.out).length;
      left.textContent = phase === 'lobby' ? `Players: ${players.length}` : `Hiders left: ${alive('hider')}`;
      seekers.textContent = phase === 'lobby' ? '' : String(alive('seeker'));
      hiders.textContent = phase === 'lobby' ? '' : String(alive('hider'));
      rows(players, myId, phase);
    },
    // alone: just a label and, while counting, the time ('' clears it)
    solo(label, seconds) {
      timer.textContent = label && seconds !== undefined ? `${label} ${time(seconds)}` : label;
      if (board.children.length === 0) rows([{ id: 0, name: 'you' }], 0, 'lobby');
    },
    // the crosshair, health and item slots
    game(visible) {
      if (visible === gameOn) return;
      gameOn = visible;
      show(vitals, 'hs-vitals', visible);
      show(bar, 'hs-slots', visible);
      if (!visible) boostShade.className = 'hs-shade hs-boost';
      boosted = false;
      hpShown = -1;   // the next status() sets the classes again
      this.crosshair(visible);
    },
    crosshair(visible) {
      if (visible === crossOn) return;
      crossOn = visible;
      show(cross, 'hs-cross', visible);
    },
    status({ health, boost = false }) {
      if (health !== hpShown) {
        hpShown = health;
        hp.textContent = String(health);
        width(hpFill, health / 100);
        vitals.className = health <= 30 ? 'hs-vitals hs-low' : 'hs-vitals';
        if (!gameOn) vitals.className += ' hs-hidden';
      }
      if (boost !== boosted) {
        boosted = boost;
        boostShade.className = boost ? 'hs-shade hs-boost hs-on' : 'hs-shade hs-boost';
      }
    },
    // list: [{id, name, count, fill, locked}], count undefined for things that do not run out
    slots(list, active) {
      const state = JSON.stringify([active, list.map(i => [i.id, i.count, i.locked, Math.round((i.fill ?? 1) * 20)])]);
      if (state === drawn) return;
      drawn = state;
      list.forEach((item, n) => {
        if (!slots[n]) {
          const box = el(bar, 'hs-slot');
          el(box, 'hs-key', String(n + 1));
          const num = el(box, 'hs-num');
          el(box, `hs-icon hs-${item.id}`);
          el(box, 'hs-label', item.name);
          slots[n] = { box, num, fill: el(el(box, 'hs-bar'), 'hs-barfill') };
        }
        const slot = slots[n], empty = item.count === 0;
        slot.box.className = `hs-slot${item.id === active ? ' hs-active' : ''}${empty ? ' hs-empty' : ''}${item.locked ? ' hs-locked' : ''}`;
        slot.num.textContent = item.count === undefined ? '' : String(item.count);
        width(slot.fill, item.count === undefined ? 0 : item.fill ?? 1);
      });
    },
    hurt() {
      hurtShade.className = 'hs-shade hs-hurt hs-on';
      clearTimeout(hurtTimer);
      hurtTimer = setTimeout(() => hurtShade.className = 'hs-shade hs-hurt', 250);
      hurtTimer?.unref?.();
    },
    feed(text) {
      line('hs-line', text);
    },
    // attacker, weapon icon, victim; mine: it was me on either side
    kill(attacker, item, victim, mine = false) {
      const node = line(mine ? 'hs-line hs-kill hs-mine' : 'hs-line hs-kill', '');
      el(node, 'hs-who', attacker);
      el(node, `hs-icon hs-${item}`);
      el(node, 'hs-whom', victim);
    },
    scoreboard(visible) {
      show(board, 'hs-board', visible);
    },
  };
}
