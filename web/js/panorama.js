// A small Panorama runtime: builds CS:GO's own layouts (web/ui/panorama/**.xml) as page elements, with their style
// sheets converted by tools/export_ui.py (web/ui/css) and laid out by web/ui/engine.css, and the game's English
// strings (web/ui/strings.json). The C++ side of each HUD panel (which classes and dialog variables it sets) is
// done by hud.js. Text from players only ever goes in through textContent.
//
//   const ui = createPanorama({ document, fetchText });
//   await ui.ready;
//   const hud = await ui.mount(parent, 'layout/hud/hud.xml');
//   ui.find(hud, 'HudHealthArmor'); ui.setVar(panel, 'health', 100); ui.snippet(parent, 'WeaponRow');

// C++ panels that load a layout of their own: tag (lower case) -> layout
export const PANEL_LAYOUTS = {
  csgohudhealtharmor: 'layout/hud/hudhealtharmor.xml',
  csgohudteamcounter: 'layout/hud/hudteamcounter.xml',
  csgohudweaponselection: 'layout/hud/hudweaponselection.xml',
  csgohudweaponpanel: 'layout/hud/hudweaponpanel.xml',
  csgohuddeathnotice: 'layout/hud/huddeathnotice.xml',
  csgohudwinpanel: 'layout/hud/hudwinpanel.xml',
  csgohudhinttext: 'layout/hud/hudhinttext.xml',
  csgohudalerts: 'layout/hud/hudalerts.xml',
  csgohudchat: 'layout/hud/hudchat.xml',
  csgoscoreboard: 'layout/scoreboard.xml',
};
// sheets every layout includes; put in the page once, unscoped
const GLOBAL_SHEETS = new Set(['styles/csgostyles.css', 'styles/panorama_base.css', 'styles/base.css',
  'styles/gamestyles.css']);
const SCALING = {
  none: 'auto', stretch: '100% 100%', 'stretch-to-fit-preserve-aspect': 'contain',
  'stretch-to-fit-x-preserve-aspect': 'contain', 'stretch-to-fit-y-preserve-aspect': 'contain',
  'stretch-to-cover-preserve-aspect': 'cover',
};

// ------------------------------------------------------------------------------------------------ XML
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = s => s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e) => e[0] === '#' ? String.fromCharCode(+e.slice(1)) : ENTITIES[e]);

// enough XML for Panorama layouts: elements and attributes; text and comments are dropped
export function parseXml(text) {
  const root = { tag: '#document', attrs: {}, children: [] };
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attrRe = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = tagRe.exec(text))) {
    if (!m[2]) continue;
    const [, close, tag, attrText, selfClose] = m;
    if (close) {
      while (stack.length > 1 && stack.pop().tag !== tag);
      continue;
    }
    const attrs = {};
    for (const a of attrText.matchAll(attrRe)) attrs[a[1]] = unescape(a[2] ?? a[3]);
    const node = { tag, attrs, children: [] };
    stack.at(-1).children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

const resource = src => src.replace(/^file:\/\/\{resources\}\//, '');
const baseName = path => path.split('/').pop().replace(/\.\w+$/, '');

// ------------------------------------------------------------------------------------------------ runtime
export function createPanorama({ document, fetchText, base = 'ui/', loadImage = defaultLoadImage }) {
  const layouts = new Map();       // path -> Promise<layout>
  const sheets = new Map();        // css path -> { style, scopes:Set, text }
  let strings = {};

  const ready = (async () => {
    strings = JSON.parse(await fetchText(`${base}strings.json`));
    addStyle('engine', await fetchText(`${base}engine.css`));
    addStyle('fonts', await fetchText(`${base}fonts/fonts.css`));
    for (const sheet of GLOBAL_SHEETS) await include(sheet, null);
  })();

  function addStyle(name, text) {
    const style = document.createElement('style');
    style.setAttribute('data-panorama', name);
    style.textContent = text;
    document.head.appendChild(style);
    return style;
  }

  // a converted sheet: its rules apply inside the panels of the layouts that include it (Panorama scopes a
  // layout's styles to that layout); keyframes are global
  async function include(path, scope) {
    let sheet = sheets.get(path);
    if (!sheet) {
      const text = await fetchText(`${base}css/${path}`).catch(() => '');
      const [withNotes, frames = ''] = text.split('/*@keyframes*/');
      const rules = withNotes.replace(/\/\*[\s\S]*?\*\//g, '');
      sheet = { rules, frames, scopes: new Set(), style: null, global: GLOBAL_SHEETS.has(path) };
      sheets.set(path, sheet);
    }
    if (sheet.global) {
      sheet.style ??= addStyle(path, sheet.rules + sheet.frames);
      return;
    }
    if (sheet.scopes.has(scope)) return;
    sheet.scopes.add(scope);
    // each selector also has to sit in (or be) a panel of one of those layouts; :where adds no specificity
    // (CSS @scope would not let a rule match the layout's own top panel)
    const within = `:where(${[...sheet.scopes].map(s => `.l-${s}, .l-${s} *`).join(', ')})`;
    const text = sheet.rules.replace(/(^|\})\s*([^{}]+?)\s*\{/g, (_, end, sel) => `${end}\n:is(${sel})${within} {`)
      + '\n' + sheet.frames;
    if (sheet.style) sheet.style.textContent = text;
    else sheet.style = addStyle(path, text);
  }

  function layout(path) {
    if (!layouts.has(path)) {
      layouts.set(path, (async () => {
        const doc = parseXml(await fetchText(`${base}panorama/${path}`));
        const root = doc.children.find(n => n.tag === 'root') ?? doc;
        const out = { path, name: baseName(path), snippets: new Map(), styles: [], panel: null };
        for (const node of root.children) {
          if (node.tag === 'styles') out.styles = node.children.filter(n => n.attrs.src).map(n => resource(n.attrs.src));
          else if (node.tag === 'snippets') for (const s of node.children) out.snippets.set(s.attrs.name, s.children[0]);
          else if (node.tag !== 'scripts') out.panel = node;
        }
        await Promise.all(out.styles.map(s => include(s, out.name)));
        return out;
      })());
    }
    return layouts.get(path);
  }

  // ---------------------------------------------------------------- text
  function localize(text) {
    if (!text) return '';
    return text.replace(/#([A-Za-z0-9_\-]+)/g, (all, token) => strings[token.toLowerCase()] ?? all);
  }

  function lookup(el, name) {
    for (let p = el; p; p = p.parentNode ?? p.parent) {
      if (p._vars && name in p._vars) return p._vars[name];
    }
    return '';
  }

  function renderLabel(el) {
    let text = localize(el._text);
    // the strings may hold dialog variables of their own, and old-style %s1 slots
    text = text.replace(/\{([a-z]):(?:[a-z]:)*([\w\-]+)\}/gi, (_, kind, name) => {
      const value = lookup(el, name);
      if (kind === 't' && typeof value === 'number') return clock(value);
      return value === undefined || value === null ? '' : String(value);
    });
    if (el._html) text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');
    if (el.textContent !== text) el.textContent = text;
  }

  // ---------------------------------------------------------------- panels
  function create(tag) {
    const el = document.createElement(`p-${tag.toLowerCase()}`);
    el.setAttribute('p', '');
    el._tag = tag;
    return el;
  }

  // builds node (and its children) under parent; nested layouts load asynchronously into `pending`
  function build(node, parent, owner, pending, into = null) {
    const el = into ?? create(node.tag);
    el._layout = el._layout ?? owner;
    const a = node.attrs;
    if (a.id && !el.id) el.id = a.id.toLowerCase();   // ids are matched without case, as Panorama does
    if (a.class) for (const c of a.class.split(/\s+/).filter(Boolean)) el.classList.add(c);
    const tag = node.tag.toLowerCase();
    if (tag === 'label' || a.text !== undefined) {
      el._text = a.text ?? '';
      el._html = a.html === 'true';
      renderLabel(el);
    }
    if (tag === 'image' || tag === 'csgoavatarimage') setImage(el, a.src, a);
    if (tag === 'progressbar') {
      for (const side of ['ProgressBarLeft', 'ProgressBarRight']) {
        const part = create('Panel');
        part.classList.add(side);
        el.appendChild(part);
      }
      setValue(el, Number(a.value ?? 0), Number(a.max ?? 1));
    }
    if (into === null) parent.appendChild(el);
    for (const child of node.children) build(child, el, owner, pending);
    const file = PANEL_LAYOUTS[tag] ?? (tag === 'frame' && a.src ? resource(a.src) : null);
    if (file && node !== owner?.panel) pending.push(mountInto(el, file));
    // <Frame snippet="x"/>: the frame becomes the snippet's top panel (scoreboard.js reads data-stat and
    // data-set off the same panel)
    if (tag === 'frame' && a.snippet) {
      const snip = findSnippet(el, a.snippet);
      if (snip) build(snip, parent, el._layout, pending, el);
    }
    for (const [k, v] of Object.entries(a)) if (k.startsWith('data-')) el.setAttribute(k, v);
    return el;
  }

  // a layout's own top panel merges into the element that loads it
  async function mountInto(el, path) {
    const lay = await layout(path).catch(() => null);
    if (!lay?.panel) return el;
    el.classList.add(`l-${lay.name}`);
    el._layout = lay;
    const pending = [];
    build(lay.panel, el.parentNode ?? el.parent, lay, pending, el);
    await Promise.all(pending);
    return el;
  }

  async function mount(parent, path) {
    await ready;
    const el = create((await layout(path)).panel?.tag ?? 'Panel');
    parent.appendChild(el);
    return mountInto(el, path);
  }

  function findSnippet(el, name) {
    for (let p = el; p; p = p.parentNode ?? p.parent) {
      const snip = p._layout?.snippets?.get(name);
      if (snip) return snip;
    }
    return null;
  }

  // a copy of a snippet of the layout parent belongs to, appended to parent (Panorama BLoadLayoutSnippet)
  function snippet(parent, name, id) {
    const node = findSnippet(parent, name);
    if (!node) throw new Error(`no snippet ${name}`);
    const pending = [];
    const el = build(node, parent, parent._layout, pending);
    if (id) el.id = id.toLowerCase();
    return el;
  }

  // a snippet built into an existing panel (Panorama BLoadLayoutSnippet on a panel made by script)
  function snippetInto(el, name) {
    const node = findSnippet(el, name);
    if (!node) throw new Error(`no snippet ${name}`);
    build(node, el.parentNode, el._layout, [], el);
    return el;
  }

  // a new empty panel of a type, as $.CreatePanel(type, parent, id)
  function panel(parent, tag = 'Panel', id = '') {
    const node = { tag, attrs: id ? { id } : {}, children: [] };
    if (tag === 'Label') node.attrs.text = '';
    return build(node, parent, parent._layout, []);
  }

  function imageUrl(src) {
    if (!src) return '';
    return src.replace(/^file:\/\/\{images\}\//, `${base}images/`).replace(/^file:\/\/\{images_econ\}\//, `${base}flash/`)
      .replace(/^file:\/\/\{resources\}\//, `${base}panorama/`);
  }

  function setImage(el, src, attrs = el._imageAttrs ?? {}) {
    el._imageAttrs = attrs;
    const url = imageUrl(src);
    if (el._src === url) return;
    el._src = url;
    el.style.setProperty('--src', url ? `url("${url}")` : 'none');
    if (attrs.scaling) el.style.setProperty('--fit', SCALING[attrs.scaling] ?? 'contain');
    if (!url) return;
    loadImage(url).then(size => {
      if (!size || el._src !== url) return;
      let { width, height } = size;
      const tw = Number(attrs.texturewidth ?? -1), th = Number(attrs.textureheight ?? -1);
      const parse = v => parseFloat(String(v));
      if (parse(tw) > 0 && parse(th) > 0) [width, height] = [parse(tw), parse(th)];
      else if (parse(tw) > 0) [width, height] = [parse(tw), height * parse(tw) / width];
      else if (parse(th) > 0) [width, height] = [width * parse(th) / height, parse(th)];
      el.style.setProperty('--iw', `${width}px`);
      el.style.setProperty('--ih', `${height}px`);
    });
  }

  function setValue(el, value, max = 1) {
    el.style.setProperty('--value', String(Math.max(0, Math.min(1, value / (max || 1)))));
  }

  function* walk(el) {
    yield el;
    for (const child of el.children ?? []) yield* walk(child);
  }

  function find(el, id) {
    id = id.toLowerCase();
    for (const node of walk(el)) if (node.id === id && node !== el) return node;
    return null;
  }

  function setVar(el, name, value) {
    el._vars ??= {};
    if (el._vars[name] === value) return;
    el._vars[name] = value;
    for (const node of walk(el)) if (node._text !== undefined) renderLabel(node);
  }

  function setText(el, text) {
    el._text = text;
    el._html = false;
    renderLabel(el);
  }

  return { ready, mount, layout, snippet, snippetInto, panel, find, walk, setVar, setText, setImage, setValue, localize,
    get strings() { return strings; } };
}

export function clock(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function defaultLoadImage(url) {
  if (typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
