// Menu panel to change an existing arena: its maps, its name, or delete it (tools/serve.py).
import { NAME, editMaps } from './arena.js';

const $ = id => document.getElementById(id);

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `failed (${res.status}), use tools/serve.py`);
}

async function readArena(name) {
  const res = await fetch(`arenas/${name}.json`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`cannot read arena ${name}`);
  return res.json();
}

// maps: [{name}]; current: the open arena or null; isDirty(): it has unsaved changes
export function arenaAdmin({ maps, list, current, isDirty, fetchData }) {
  const panel = $('manage'), status = text => $('managestatus').textContent = text;
  let chosen = [], loaded = '';

  const show = () => {
    const filter = $('managefilter').value.toLowerCase();
    $('managepick').replaceChildren(...maps.filter(m => m.name.toLowerCase().includes(filter) && !chosen.includes(m.name))
      .map(m => new Option(m.name, m.name)));
    $('managechosen').replaceChildren(...chosen.map(n => new Option(n, n)));
  };
  const select = async name => {
    loaded = '';
    chosen = [];
    $('managename').value = name;
    status('');
    try {
      if (name) chosen = Object.keys((await readArena(name)).maps);
      loaded = name;
    } catch (e) { status(e.message); }
    show();
  };
  const run = action => async () => {
    try {
      if (!loaded) throw new Error('choose an arena');
      if (loaded === current && isDirty()) throw new Error('unsaved changes: press K first');
      await action(loaded);
    } catch (e) { status(e.message); }
  };
  const open = name => location.assign(name ? `?arena=${encodeURIComponent(name)}` : location.pathname);

  $('managearena').replaceChildren(...list.map(n => new Option(n, n)));
  $('managearena').value = list.includes(current) ? current : list[0] ?? '';
  $('managearena').onchange = e => select(e.target.value);
  $('managefilter').oninput = show;
  $('managepick').onchange = () => { if ($('managepick').value) chosen.push($('managepick').value); show(); };
  $('managechosen').onchange = () => { chosen = chosen.filter(n => n !== $('managechosen').value); show(); };
  // keep typing away from the game's key listeners
  for (const type of ['keydown', 'keyup']) panel.addEventListener(type, e => e.stopPropagation());

  $('apply').onclick = run(async name => {
    if (!chosen.length) throw new Error('keep at least one map');
    const arena = await readArena(name), datas = {};
    status('saving…');
    for (const map of new Set([...Object.keys(arena.maps), ...chosen])) datas[map] = await fetchData(map);
    const next = editMaps(arena, datas, chosen);
    const lost = ['doorways', 'spawns', 'connectors'].map(k => [(arena[k]?.length ?? 0) - next[k].length, k]).filter(([n]) => n);
    if (lost.length && !confirm(`This also drops ${lost.map(([n, k]) => `${n} ${k}`).join(', ')} of the removed maps. Continue?`)) return status('');
    await post('save-arena', { name, ...next });
    open(name);
  });
  $('rename').onclick = run(async name => {
    const to = $('managename').value.trim();
    if (!NAME.test(to)) throw new Error('name: use a-z 0-9 _ -');
    if (to === name) return;
    await post('rename-arena', { name, to });
    open(name === current ? to : current);
  });
  $('delete').onclick = run(async name => {
    if (!confirm(`Delete arena ${name}? It is moved to web/arenas/.trash/.`)) return;
    await post('delete-arena', { name });
    open(name === current ? null : current);
  });
  select($('managearena').value);
}
