// The heads-up display: CS:GO's own Panorama HUD (layout/hud/hud.xml and the panels it holds, from the game files
// in web/ui, built by panorama.js) driven the way the game's C++ panels drive it: the same classes, dialog
// variables and snippets. Hide and seek: seekers are the CT side, hiders the T side.
// The crosshair is drawn by the engine in CS:GO, not by Panorama: crosshairRects() follows cl_crosshair*.
// Player names are untrusted: they reach the page through textContent only (panorama.js).
import { createPanorama, clock } from './panorama.js';

export const SIDE = { seeker: 'CT', hider: 'TERRORIST' };
const TEAM = { seeker: 'CT', hider: 'T' };

// each item as the HUD shows it: icon (materials/panorama/images/icons/equipment), name (csgo_english.txt)
export const ITEM_HUD = {
  knife: { icon: 'icons/equipment/knife.svg', iconT: 'icons/equipment/knife_t.svg', name: '#SFUI_WPNHUD_Knife' },
  taser: { icon: 'icons/equipment/taser.svg', name: '#SFUI_WPNHUD_Taser' },
  healthshot: { icon: 'icons/equipment/healthshot.svg', name: '#SFUI_WPNHUD_Healthshot' },
  bumpmine: { icon: 'icons/equipment/bumpmine.svg', name: '#SFUI_WPNHUD_BumpMine' },
};

// CS:GO settings the HUD follows; defaults are the owner's config.cfg (see docs/reports/hud.md)
export const HUD_DEFAULTS = {
  cl_crosshairstyle: 4, cl_crosshairsize: 1, cl_crosshairgap: -4, cl_crosshairthickness: 1,
  cl_crosshaircolor: 5, cl_crosshaircolor_r: 255, cl_crosshaircolor_g: 255, cl_crosshaircolor_b: 255,
  cl_crosshairalpha: 255, cl_crosshairusealpha: 1, cl_crosshairdot: 0, cl_crosshair_t: 0,
  cl_crosshair_drawoutline: 0, cl_crosshair_outlinethickness: 1,
  cl_hud_color: 11, hud_scaling: 0.95, cl_hud_playercount_showcount: 0,
};
// cl_crosshaircolor 0-4 (game_options.consoles.txt); 5 takes r, g, b
const CROSSHAIR_COLORS = [[250, 50, 50], [50, 250, 50], [250, 250, 50], [50, 50, 250], [50, 250, 250]];

const NOTICE_LIFE = 5, NOTICE_LOCAL = 1.5, NOTICE_FADE = 1;   // huddeathnotice.css DeathNoticeLifetime etc.
const SELECTION_FADE = 2.5;     // s after a switch until the other items fade (C++ value, not in the files)
const CRITICAL_HEALTH = 20;     // hud-HA--critical below this (C++ value, not in the files)
const AVATARS_LARGE = 5;        // more players on a side than this: small avatars

// s: seconds; Infinity never fires (a message that stays)
const later = (fn, s) => {
  if (!Number.isFinite(s)) return 0;
  const t = setTimeout(fn, s * 1000);
  t?.unref?.();
  return t;
};

// The crosshair rectangles in screen pixels, {x, y, w, h} with x, y the top left corner relative to the
// centre, as CS:GO draws its classic crosshairs: YRES(v) = v * height / 480; the static styles keep the base
// distance 4 scaled by height / 1200 and add cl_crosshairgap.
export function crosshairRects(cvars, screenHeight) {
  const c = { ...HUD_DEFAULTS, ...cvars };
  const yres = v => Math.round(v * screenHeight / 480);
  const size = yres(c.cl_crosshairsize);
  const thick = Math.max(1, yres(c.cl_crosshairthickness));
  const gap = Math.ceil(4 * screenHeight / 1200) + Math.trunc(c.cl_crosshairgap);
  const half = Math.floor(thick / 2);
  const inner = -gap - half;            // left edge of the gap
  const far = inner + 2 * gap + thick;  // right edge of the gap
  const rects = [];
  const bar = (x, y, w, h) => { if (w > 0 && h > 0) rects.push({ x, y, w, h }); };
  bar(inner - size, -half, size, thick);
  bar(far, -half, size, thick);
  if (!Number(c.cl_crosshair_t)) bar(-half, inner - size, thick, size);
  bar(-half, far, thick, size);
  if (Number(c.cl_crosshairdot)) bar(-half, -half, thick, thick);
  return rects;
}

export function crosshairColor(cvars) {
  const c = { ...HUD_DEFAULTS, ...cvars };
  const rgb = Number(c.cl_crosshaircolor) === 5 ? [c.cl_crosshaircolor_r, c.cl_crosshaircolor_g, c.cl_crosshaircolor_b]
    : CROSSHAIR_COLORS[c.cl_crosshaircolor] ?? CROSSHAIR_COLORS[1];
  const alpha = Number(c.cl_crosshairusealpha) ? c.cl_crosshairalpha / 255 : 1;
  return [...rgb.map(Number), alpha];
}

export function createHud(document, { fetchText = defaultFetch, settings = {}, base = 'ui/', loadImage } = {}) {
  const cvars = { ...HUD_DEFAULTS, ...settings };
  const ui = createPanorama({ document, fetchText, base, loadImage });
  const win = document.defaultView ?? globalThis;

  // the 1080-line Panorama root, scaled to the window
  const root = document.createElement('div');
  root.className = 'p-root';
  document.body.appendChild(root);
  const cross = document.createElement('div');
  cross.className = 'hs-crosshair';
  document.body.appendChild(cross);

  function fit() {
    const w = win.innerWidth ?? 1920, h = win.innerHeight ?? 1080;
    const k = h / 1080;
    root.style.width = `${w / k}px`;
    root.style.transform = `scale(${k})`;
    drawCrosshair();
  }
  win.addEventListener?.('resize', fit);

  let hud = null, gameOn = false, crossOn = false, boardOn = false, soloLabel = '';
  const panels = {};
  let last = { round: null, players: [], myId: null }, roundKills = 0;
  const wins = { CT: 0, TERRORIST: 0 };
  let lastPhase = null, hpShown = null, slotsDrawn = '', boosted = false;
  const pending = [];
  const whenReady = fn => hud ? fn() : pending.push(fn);

  const ready = (async () => {
    fit();
    hud = await ui.mount(root, 'layout/hud/hud.xml');
    for (const id of ['HudHealthArmor', 'HudTeamCounter', 'HudWeaponSelection', 'HudWeaponPanel', 'HudDeathNotice',
      'HudWinPanel', 'HudHintText', 'HudAlerts', 'Scoreboard']) panels[id] = ui.find(hud, id);
    applySettings();
    setupTeamCounter();
    setupWeaponPanel();
    setupWinPanel();
    show(panels.Scoreboard, false);
    while (pending.length) pending.shift()();
  })();

  const has = (el, c, on) => { if (el) el.classList[on ? 'add' : 'remove'](c); };
  // panel.visible in Panorama: the visibility property itself, which beats any style sheet
  const show = (el, on) => {
    if (!el) return;
    if (on) el.style.removeProperty('--vis');
    else el.style.setProperty('--vis', 'none', 'important');
  };
  const byClass = (el, c) => { for (const n of ui.walk(el)) if (n.classList?.contains(c)) return n; return null; };
  const text = (el, value) => { if (el) ui.setText(el, String(value)); };

  function applySettings() {
    if (!hud) return;
    for (let i = 0; i <= 11; i++) has(hud, `csgo-hud--cl-hud-color-${i}`, i === Number(cvars.cl_hud_color));
    hud.style.zoom = String(cvars.hud_scaling);   // scales the panels, not the area they sit in
    drawCrosshair();
  }

  // ---------------------------------------------------------------- crosshair (engine drawn, screen pixels)
  function drawCrosshair() {
    cross.replaceChildren();
    cross.style.cssText = 'position:fixed;left:50%;top:50%;width:0;height:0;pointer-events:none;'
      + (crossOn ? '' : 'display:none');
    if (!crossOn) return;
    const [r, g, b, a] = crosshairColor(cvars);
    const outline = Number(cvars.cl_crosshair_drawoutline) ? Number(cvars.cl_crosshair_outlinethickness) : 0;
    // the window's centre pixel, as the engine's integer centre
    const h = win.innerHeight ?? 1080, w = win.innerWidth ?? 1920;
    const ox = Math.floor(w / 2) - w / 2, oy = Math.floor(h / 2) - h / 2;
    for (const rect of crosshairRects(cvars, h)) {
      const bar = document.createElement('div');
      bar.style.cssText = `position:absolute;left:${rect.x + ox}px;top:${rect.y + oy}px;width:${rect.w}px;`
        + `height:${rect.h}px;background:rgba(${r},${g},${b},${a});`
        + (outline ? `outline:${outline}px solid rgba(0,0,0,${a})` : '');
      cross.appendChild(bar);
    }
  }

  // ---------------------------------------------------------------- team counter: timer, alive, avatars
  function setupTeamCounter() {
    const tc = panels.HudTeamCounter;
    if (!tc) return;
    has(tc, 'TeamCounter__Align--Top', true);
    show(ui.find(tc, 'BombStatus'), false);
    show(byClass(tc, 'JoinPanelRoot'), false);
  }

  function avatars(side, players) {
    const tc = panels.HudTeamCounter;
    const t = TEAM[side];
    const large = ui.find(tc, `TeamLarge${t}`);
    const rows = [ui.find(tc, `TeamSmall${t}__Row1`), ui.find(tc, `TeamSmall${t}__Row2`)];
    const small = players.length > AVATARS_LARGE;
    const key = JSON.stringify([small, players.map(p => [p.id, !!p.out])]);
    if (!large || large._drawn === key) return;
    large._drawn = key;
    for (const box of [large, ...rows]) box?.replaceChildren();
    players.forEach((p, i) => {
      const parent = small ? rows[i < Math.ceil(players.length / 2) ? 0 : 1] : large;
      if (!parent) return;
      const a = ui.snippet(parent, small ? 'AvatarSmallSnippet' : 'AvatarLargeSnippet');
      const L = small ? 'AvatarS' : 'AvatarL';
      const bg = ui.find(a, `${L}__ImageBG`);
      for (const c of [`AvatarImage${t}__Color`, `${L}__Default--${t}`, `Avatar__PlayerBorder--${t}`]) has(bg, c, true);
      show(ui.find(a, 'HealthBar'), false);
      show(ui.find(a, 'ArsenalProgress'), false);
      // no Steam avatars here: the team picture shows, as with cl_hide_avatar_images
      show(ui.find(a, 'AvatarImage'), false);
      if (p.out) {
        // the C++ panel moves the skull from #Invisible into #Visible for a dead player
        const skull = ui.find(a, 'Skull');
        has(skull, `Avatar__Skull--${t}`, true);
        ui.find(a, 'Visible')?.appendChild(skull);
        has(bg, 'Avatar__BG--Hidden', true);
      }
    });
  }

  function teamCounter(round, players) {
    const tc = panels.HudTeamCounter;
    if (!tc) return;
    text(ui.find(tc, 'TimerText'), clock(round.timeLeft));
    const lobby = round.phase === 'lobby';
    const counts = !!Number(cvars.cl_hud_playercount_showcount);
    for (const side of ['seeker', 'hider']) {
      const t = TEAM[side];
      const team = lobby ? [] : players.filter(p => p.role === side);
      text(ui.find(tc, `AliveCount${t}`), team.filter(p => !p.out).length);
      show(ui.find(tc, `AliveBackground${t}`), counts && !lobby);
      avatars(side, counts ? [] : team);
    }
    text(ui.find(tc, 'ScoreCT'), wins.CT);
    text(ui.find(tc, 'ScoreT'), wins.TERRORIST);
  }

  // ---------------------------------------------------------------- health
  function health(hp, hurt = false) {
    const ha = panels.HudHealthArmor;
    if (!ha) return;
    hurt ||= hpShown !== null && hp < hpShown;
    hpShown = hp;
    ui.setVar(ha, 'health', hp);
    ui.setVar(ha, 'armor', 0);
    ui.setValue(ui.find(ha, 'HealthBar'), hp, 100);
    ui.setValue(ui.find(ha, 'ArmorBar'), 0, 100);
    has(ha, 'hud-HA--critical', hp > 0 && hp < CRITICAL_HEALTH);
    if (hurt) {
      has(ha, 'hud-HA--on-damage', true);
      clearTimeout(ha._dmg);
      ha._dmg = later(() => has(ha, 'hud-HA--on-damage', false), 0.5);
    }
  }

  // ---------------------------------------------------------------- weapon selection and ammo
  const rows = new Map();    // item id -> { row, icon, img }
  let fadeTimer = 0, selected = null;

  function setupWeaponPanel() {
    has(panels.HudWeaponSelection, 'weapon-selection--animation-enable', true);
    const wp = panels.HudWeaponPanel;
    if (!wp) return;
    for (const id of ['KillEaterContent', 'KillCountText', 'AmmoAnim', 'AmmoBurstIcons', 'DefuseIcon']) show(ui.find(wp, id), false);
  }

  function weaponRow(n) {
    const list = ui.find(panels.HudWeaponSelection, 'weapon-selection-list');
    const row = ui.snippet(list, 'WeaponRow');
    ui.setVar(row, 'WeaponRow--binding', String(n + 1));
    const icon = ui.snippet(ui.find(row, 'icon-container'), 'WeaponIcon');
    for (const id of ['action-binding-glyph', 'action-binding-glyph-slots']) show(ui.find(icon, id), false);
    return { row, icon, img: byClass(icon, 'weapon-selection-item-icon-main') };
  }

  // list: [{id, name, count, fill, locked}] in slot order; count undefined for an item that does not run out
  function slots(list, active, role) {
    const sel = panels.HudWeaponSelection;
    if (!sel) return;
    const state = JSON.stringify([active, role, list.map(i => [i.id, i.count, i.locked])]);
    if (state === slotsDrawn) return;
    slotsDrawn = state;
    // rows flow upward: the last slot is made first so slot 1 sits on top
    if (!rows.size) for (let n = list.length - 1; n >= 0; n--) rows.set(list[n].id, weaponRow(n));
    for (const item of list) {
      const r = rows.get(item.id);
      if (!r) continue;
      const hudItem = ITEM_HUD[item.id] ?? ITEM_HUD.knife;
      const have = !item.locked && item.count !== 0;
      ui.setImage(r.img, `file://{images}/${role === 'hider' && hudItem.iconT ? hudItem.iconT : hudItem.icon}`,
        { textureheight: '48' });
      ui.setVar(r.icon, 'WeaponIcon--name', ui.localize(hudItem.name));
      ui.setVar(r.icon, 'WeaponIcon--itemcount', item.count ?? 1);
      has(r.icon, 'weapon-selection-item--has-multiple', (item.count ?? 1) > 1);
      // an item that comes back (recharged) slides in again, which also plays the pick-up flash
      has(r.icon, 'weapon-selection-item--active', have);
      has(r.row, 'weapon-row--active', have);
      show(r.row, have);
      const on = item.id === active;
      has(r.icon, 'weapon-selection-item--selected', on);
      has(r.row, 'weapon-row--selected', on);
      has(r.icon, 'weapon-selection-item--fade-ok', !on);
    }
    if (active !== selected) {
      selected = active;
      has(sel, 'weapon-selection--fade', false);
      clearTimeout(fadeTimer);
      fadeTimer = later(() => has(sel, 'weapon-selection--fade', true), SELECTION_FADE);
    }
    weaponPanel(list.find(i => i.id === active));
  }

  function weaponPanel(item) {
    const wp = panels.HudWeaponPanel;
    if (!wp) return;
    const ammo = !!item && item.count !== undefined;
    has(wp, 'WeaponPanel--Hidden', !gameOn || (!ammo && roundKills === 0));
    show(ui.find(wp, 'AmmoContent'), ammo);
    if (ammo) {
      text(ui.find(wp, 'AmmoTextClip'), item.count);
      text(ui.find(wp, 'AmmoTextTotal'), '');
    }
    // the kill icons of this round
    const icons = ui.find(wp, 'KillCountIcons');
    [...(icons?.children ?? [])].forEach((icon, i) => has(icon, 'Kills__Icon--Hidden', i >= roundKills));
  }

  // ---------------------------------------------------------------- kill feed
  function notice(attacker, item, victim, { killer = false, died = false, attackerSide = 'seeker', victimSide = 'hider' } = {}) {
    const list = ui.find(panels.HudDeathNotice, 'VisibleNotices');
    if (!list) return null;
    const n = ui.snippet(list, 'DeathNotice');
    const a = ui.find(n, 'Attacker'), v = ui.find(n, 'Victim');
    ui.setVar(a, 'name', attacker);
    ui.setVar(v, 'name', victim);
    has(a, attackerSide === 'seeker' ? 'DeathNoticeCTColor' : 'DeathNoticeTColor', true);
    has(v, victimSide === 'seeker' ? 'DeathNoticeCTColor' : 'DeathNoticeTColor', true);
    const hudItem = ITEM_HUD[item] ?? ITEM_HUD.knife;
    ui.setImage(ui.find(n, 'Weapon'), `file://{images}/${hudItem.icon}`, { textureheight: '24', scaling: 'none' });
    has(n, 'DeathNotice_Killer', killer);
    has(n, 'DeathNotice_Victim', died);
    later(() => {
      has(n, 'FadeOut', true);
      later(() => n.remove(), NOTICE_FADE);
    }, NOTICE_LIFE * (killer || died ? NOTICE_LOCAL : 1));
    while (list.children.length > 8) list.children[0].remove();
    return n;
  }

  // ---------------------------------------------------------------- win panel, alerts, hints
  function setupWinPanel() {
    const wp = panels.HudWinPanel;
    if (!wp) return;
    // only the main row (team and title, MVP): no fun facts, medals, rank-ups, gun game or round report
    for (const el of [...ui.walk(wp)]) {
      if (el.classList?.contains('WinPanelRow') && el.id !== 'winpanelrow') has(el, 'WinPanelRow--Hidden', true);
    }
    for (const id of ['RoundImpactScoreReport', 'id-survival-winpanel']) show(ui.find(wp, id), false);
    has(ui.find(wp, 'MVP'), 'MVP--Hidden', true);
    has(wp, 'WinPanelRoot--HideAnim', true);   // the panel starts hidden
  }

  function winPanel(winner) {
    const wp = panels.HudWinPanel;
    if (!wp) return;
    for (const c of ['WinPanelRoot--CTWin', 'WinPanelRoot--TWin', 'WinPanelRoot--Draw', 'WinPanelRoot--HideAnim']) has(wp, c, false);
    if (!winner) {
      has(wp, 'WinPanelRoot--ShowAnim', false);
      if (wp._shown) has(wp, 'WinPanelRoot--HideAnim', true);
      wp._shown = false;
      return;
    }
    const side = winner === 'seekers' ? 'CT' : winner === 'hiders' ? 'TERRORIST' : null;
    has(wp, side === 'CT' ? 'WinPanelRoot--CTWin' : side ? 'WinPanelRoot--TWin' : 'WinPanelRoot--Draw', true);
    text(ui.find(wp, 'Title'), ui.localize(side === 'CT' ? '#SFUI_WinPanel_CT_Win' : side ? '#SFUI_WinPanel_T_Win' : '#SFUI_WinPanel_Round_Draw'));
    has(wp, 'WinPanelRoot--ShowAnim', true);
    wp._shown = true;
  }

  let alertTimer = 0, hintTimer = 0;
  function alert(message, seconds = 3) {
    const al = panels.HudAlerts;
    if (!al) return;
    clearTimeout(alertTimer);
    const off = () => { has(al, 'AlertVisible', false); has(al, 'AlertHidden', true); };
    if (!message) return off();
    text(ui.find(al, 'AlertText'), ui.localize(message));
    has(al, 'AlertHidden', false);
    has(al, 'AlertVisible', true);
    alertTimer = later(off, seconds);
  }

  function hint(message, seconds = 4) {
    const h = panels.HudHintText;
    if (!h) return;
    clearTimeout(hintTimer);
    has(h, 'hud-hint--visible', false);
    if (!message) return;
    text(ui.find(h, 'HintLabel'), ui.localize(message));
    void h.offsetWidth;   // re-adding the class restarts the fade-in
    has(h, 'hud-hint--visible', true);
    hintTimer = later(() => has(h, 'hud-hint--visible', false), seconds);
  }

  // ---------------------------------------------------------------- scoreboard (scoreboard.xml, as scoreboard.js fills it)
  const BOARD_STATS = ['status', 'ping', 'rank', 'avatar', 'name', 'flair', 'kills', 'assists', 'deaths', 'mvps', 'score'];
  const TITLED = new Set(['kills', 'assists', 'deaths', 'mvps', 'score']);
  let board = null;
  function buildBoard() {
    const sb = panels.Scoreboard;
    if (!sb || board) return;
    const main = ui.snippet(sb, 'snippet_scoreboard-classic--no-timeline');
    board = { main, rows: new Map() };
    show(ui.find(main, 'id-sb-team--Spectator'), false);
    show(byClass(main, 'sb-footer-panel'), false);
    show(ui.find(main, 'id-sb-meta__button-panel'), false);
    show(ui.find(main, 'id-sb-meta__mode__image'), false);
    text(ui.find(main, 'id-sb-meta__labels__mode-map'), 'Seek House');
    const labels = ui.find(main, 'id-sb-players-table__labels-row');
    for (const stat of BOARD_STATS) {
      const cell = ui.panel(labels, 'Button', `id-sb-${stat}`);
      for (const c of ['sb-row__cell', `sb-row__cell--${stat}`, 'sb-row__cell--label']) cell.classList.add(c);
      ui.setText(ui.panel(cell, 'Label', `label-id-sb-${stat}`), TITLED.has(stat) ? `#Scoreboard_${stat}` : '');
    }
  }

  function scoreRow(p, myId) {
    const side = SIDE[p.role] ?? 'TERRORIST';
    const table = ui.find(board.main, `players-table-${side}`);
    let row = board.rows.get(p.id);
    if (!row) {
      row = ui.panel(table, 'Panel', `player-${p.id}`);
      ui.snippetInto(row, 'snippet_scoreboard-classic__row--casual');
      let i = 0;
      for (const cell of ui.walk(row)) {
        const stat = cell.getAttribute?.('data-stat');
        if (!stat) continue;
        cell.classList.add('sb-row__cell', `sb-row__cell--${stat}`);
        // no money in hide and seek; set 1 is the second page of stats that the scoreboard cycles to
        if (cell.getAttribute('data-set') === '1' || stat === 'money') show(cell, false);
        else if (i++ % 2) cell.classList.add('sb-row__cell--dark');
      }
      board.rows.set(p.id, row);
    }
    if (row.parentNode !== table) table.appendChild(row);
    for (const s of Object.values(SIDE)) has(row, `sb-team--${s}`, s === side);
    // the team's picture in place of a Steam avatar (scoreboard.js: sb-row__cell--avatar--<team>)
    const avatar = [...ui.walk(row)].find(c => c.getAttribute?.('data-stat') === 'avatar');
    const image = avatar && ui.find(avatar, 'image');
    for (const s of Object.values(SIDE)) has(image, `sb-row__cell--avatar--${s}`, s === side);
    // Panorama squishes the 64 px avatar into the 24 px cell (overflow: squish); CSS has no such thing
    if (image) { image.style.width = '100%'; image.style.height = '100%'; }
    has(row, 'sb-row--localplayer', p.id === myId);
    has(row, 'sb-row--dead', !!p.out);
    const label = stat => {
      const cell = [...ui.walk(row)].find(c => c.getAttribute?.('data-stat') === stat);
      return cell && (ui.find(cell, 'label') ?? ui.find(cell, 'name'));
    };
    text(label('name'), p.name);
    text(label('kills'), p.tags ?? 0);
    text(label('assists'), 0);
    text(label('deaths'), p.deaths ?? 0);
    text(label('score'), (p.tags ?? 0) * 2);
    return row;
  }

  function scoreboardUpdate() {
    if (!boardOn || !hud) return;
    buildBoard();
    if (!board) return;
    const { round, players, myId } = last;
    const seen = new Set();
    for (const p of [...players].sort((a, b) => (b.tags ?? 0) - (a.tags ?? 0))) { scoreRow(p, myId); seen.add(p.id); }
    for (const [id, row] of board.rows) if (!seen.has(id)) { row.remove(); board.rows.delete(id); }
    for (const [side, role] of [['CT', 'seeker'], ['TERRORIST', 'hider']]) {
      const team = players.filter(p => p.role === role);
      ui.setVar(board.main, `sb_team_score--${side}`, wins[side]);
      ui.setVar(board.main, `sb_team_name--${side}`, ui.localize(side === 'CT' ? '#SFUI_CT_Label' : '#SFUI_T_Label'));
      ui.setVar(board.main, `${side}_alive`, team.filter(p => !p.out).length);
      ui.setVar(board.main, `${side}_total`, team.length);
    }
    ui.setVar(board.main, 's_gametime_time', round ? clock(round.timeLeft) : '');
  }

  // ---------------------------------------------------------------- the API game.js uses
  const api = {
    ready,
    ui,
    // round: {phase, timeLeft}; players: [{id, name, role, out, tags, deaths}]
    round(round, players, myId) {
      last = { round, players, myId };
      whenReady(() => {
        if (round.phase !== lastPhase) {
          if (round.phase === 'hiding') { roundKills = 0; winPanel(null); }
          lastPhase = round.phase;
        }
        teamCounter(round, players);
        scoreboardUpdate();
      });
    },
    // alone: an alert on a new label and the time on the round timer ('' clears the label)
    solo(label, seconds) {
      whenReady(() => {
        text(ui.find(panels.HudTeamCounter, 'TimerText'), seconds === undefined ? '0:00' : clock(seconds));
        if (label && label !== soloLabel) alert(label, 3);
        soloLabel = label;
      });
    },
    // the crosshair, health and item slots
    game(visible) {
      if (visible === gameOn) return;
      gameOn = visible;
      whenReady(() => {
        has(panels.HudHealthArmor, 'hud-HA--active', visible);
        has(panels.HudWeaponSelection, 'weapon-selection--hidden', !visible);
        has(panels.HudWeaponPanel, 'WeaponPanel--Hidden', !visible);
        slotsDrawn = '';
      });
      api.crosshair(visible);
    },
    crosshair(visible) {
      if (visible === crossOn) return;
      crossOn = visible;
      drawCrosshair();
    },
    status({ health: hp, boost = false }) {
      whenReady(() => {
        if (hp !== hpShown) health(hp);
        if (boost !== boosted) { boosted = boost; has(hud, 'hs-boosted', boost); }
      });
    },
    slots(list, active, role) {
      whenReady(() => slots(list, active, role ?? last.players.find(p => p.id === last.myId)?.role ?? 'seeker'));
    },
    hurt() { whenReady(() => { if (hpShown !== null) health(hpShown, true); }); },
    // a line of news: the hint panel
    feed(message) { whenReady(() => hint(message)); },
    hint(message, seconds) { whenReady(() => hint(message, seconds)); },
    alert(message, seconds) { whenReady(() => alert(message, seconds)); },
    // attacker, item, victim; who: true (me on either side) or {killer, died, attackerSide, victimSide}
    kill(attacker, item, victim, who = false) {
      const opts = typeof who === 'object' ? who : { killer: who, died: false };
      if (opts.killer) roundKills++;
      whenReady(() => notice(attacker, item, victim, opts));
    },
    // round over: 'seekers', 'hiders' or null for a draw; counts it in the score
    win(winner) {
      if (winner === 'seekers') wins.CT++;
      else if (winner === 'hiders') wins.TERRORIST++;
      whenReady(() => { winPanel(winner ?? 'draw'); if (last.round) teamCounter(last.round, last.players); });
    },
    scoreboard(visible) {
      boardOn = visible;
      whenReady(() => { show(panels.Scoreboard, visible); scoreboardUpdate(); });
    },
    // cl_crosshair*, cl_hud_color, hud_scaling, cl_hud_playercount_showcount
    settings(changes) {
      Object.assign(cvars, changes);
      whenReady(applySettings);
      if (last.round) api.round(last.round, last.players, last.myId);
    },
    get cvars() { return { ...cvars }; },
  };
  return api;
}

function defaultFetch(url) {
  return fetch(url).then(r => { if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.text(); });
}
