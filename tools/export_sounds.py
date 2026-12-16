"""Export the CS:GO sound scripts the game plays to web/data/sounds.json, and copy their sound files to web/sounds.

Reads (all under game/csgo, see tools/extract_game.py):
  scripts/game_sounds_manifest.txt and the files it lists, sound/music/valve_csgo_01/game_sounds_music.txt
  scripts/sound_operator_stacks.txt     how volume falls off with distance, per stack (update_default, CS_update_*)
  scripts/soundmixers.txt               mix group volumes of Default_Mix, and which sounds belong to which group
  scripts/surfaceproperties_*.txt       footstep sound names per surface ($surfaceprop)
  materials/**.vmt and the map's packed materials: $surfaceprop per material, for footsteps
  maps/seek_house.bsp                   sound names its entities use (doors, ambient sounds)

Writes:
  web/data/sounds.json   {entries, stacks, mixgroups, surfaces, materials, cvars}; see web/js/sound.js
  web/sounds/<path>      every file those entries name, at its game path below sound/ (e.g. weapons/knife/x.wav).
                         .wav files the browser cannot decode (Microsoft ADPCM) are decoded to 16-bit PCM;
                         MP3 data inside a .wav keeps its .wav name (browsers sniff the content).

usage: python tools/export_sounds.py
"""
import io
import json
import os
import re
import shutil
import struct
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAME = os.path.join(ROOT, 'game', 'csgo')
OUT_JSON = os.path.join(ROOT, 'web', 'data', 'sounds.json')
OUT_SOUNDS = os.path.join(ROOT, 'web', 'sounds')
MAP = 'maps/seek_house.bsp'
MUSIC_KIT = 'valve_csgo_01'

# the sound entries this game plays (regular expressions over entry names, matched whole)
WANTED = [
    r'Weapon_Knife\.(Deploy|Slash|Stab|Hit|HitWall)', r'Weapon\.WeaponMove[123]',
    r'Weapon_Taser\.(Draw|Single|Hit)', r'Player\.DeathTaser',
    r'Healthshot\.(Prepare|Thud|Success)', r'HealthShot\.Pickup', r'HEGrenade\.Draw',
    r'Survival\.(BumpMine\w+|BumpIdle)',
    r'(CT|T|Land)_\w+\.Step(Left|Right)', r'(ct|t)_wade\.Step(Left|Right)', r'(CT|T)_Default\.(Suit|SuitLand)',
    r'Default\.(Land|WalkJump|ImpactSoft|ImpactHard)', r'Player\.(Death|DeathFem|DeathHeadShot|FallDamage|DamageKevlar|'
    r'DamageHeadShot|DamageHelmet|PickupWeapon|PickupWeaponSilent|Wade|Swim|DenyWeaponSelection)',
    r'BaseEntity\.(EnterWater|ExitWater)', r'Physics\.WaterSplash',
    rf'Music\.(StartRound_0[123]|StartAction_01|TenSecCount|WonRound|LostRound|DeathCam|MVPAnthem_01)\.{MUSIC_KIT}',
    r'UI\.(CounterBeep|CounterDoneBeep|DeathNotice|PlayerPing)', r'Buttons\.snd\d+',
    r'Breakable\.Mat\w+', r'Doors\.\w+(\.\w+)?', r'DoorHandles\.\w+',     # the map's doors and breakables
]
WANTED_FILES = ['scripts/game_sounds_doors.txt']        # everything in these (the map's doors use them)

PREFIX_CHARS = '*#@><^)(}$!?~&`'                          # Source's sound characters in front of a path
SNDLVL = {'SNDLVL_NONE': 0, 'SNDLVL_IDLE': 60, 'SNDLVL_TALKING': 60, 'SNDLVL_STATIC': 66, 'SNDLVL_NORM': 75,
          'SNDLVL_GUNFIRE': 140}
PITCH = {'PITCH_NORM': 100, 'PITCH_LOW': 95, 'PITCH_HIGH': 120}
VOL = {'VOL_NORM': 1.0}


# ---------------------------------------------------------------- KeyValues

def tokens(text):
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c in ' \t\r\n':
            i += 1
        elif text.startswith('//', i):
            j = text.find('\n', i)
            i = n if j < 0 else j
        elif c in '{}':
            yield c
            i += 1
        elif c == '"':
            j = text.find('"', i + 1)
            if j < 0:
                j = n
            yield ('s', text[i + 1:j])
            i = j + 1
        elif c == '[':
            j = text.find(']', i)
            yield ('c', text[i + 1:j])
            i = j + 1
        else:
            j = i
            while j < n and text[j] not in ' \t\r\n{}"':
                j += 1
            yield ('s', text[i:j])
            i = j


def pc_condition(cond):
    """Source's [$WIN32] style conditions, evaluated for a PC."""
    ok = True
    for part in re.split(r'\s*(?:&&|\|\|)\s*', cond):
        neg = part.startswith('!')
        name = part.lstrip('!$').upper()
        value = name in ('WIN32', 'WINDOWS', 'PC', 'WIN64')
        ok = ok and (value != neg)
    return ok


def parse_kv(text):
    """KeyValues as a list of (key, value) pairs; value is a str or a nested list. Duplicate keys stay."""
    stack = [[]]
    pending = None
    for tok in tokens(text):
        top = stack[-1]
        if tok == '{':
            node = []
            top.append((pending if pending is not None else '', node))
            stack.append(node)
            pending = None
        elif tok == '}':
            if len(stack) > 1:
                stack.pop()
            pending = None
        elif tok[0] == 'c':
            if not pc_condition(tok[1]) and top:
                top.pop()
        elif pending is None:
            pending = tok[1]
        else:
            top.append((pending, tok[1]))
            pending = None
    return stack[0]


def get(pairs, key, default=None):
    key = key.lower()
    for k, v in pairs:
        if k.lower() == key:
            return v
    return default


def get_all(pairs, key):
    key = key.lower()
    return [v for k, v in pairs if k.lower() == key]


def read_text(path):
    with open(path, 'rb') as f:
        data = f.read()
    if data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return data.decode('utf-16')
    return data.decode('utf-8', errors='replace')


def game_path(path):
    return os.path.join(GAME, *path.split('/'))


# ---------------------------------------------------------------- numbers in sound scripts

def number(value, table=None):
    value = value.strip()
    if table and value.upper() in table:
        return table[value.upper()]
    m = re.match(r'SNDLVL_(\d+)DB', value.upper())
    if m:
        return float(m.group(1))
    try:
        return float(value)
    except ValueError:
        return None


def number_range(value, table=None):
    """'0.9, 1.0' -> [0.9, 1.0]; '100' -> [100, 100]"""
    parts = [number(p, table) for p in value.split(',')]
    parts = [p for p in parts if p is not None]
    if not parts:
        return None
    return [parts[0], parts[-1]]


# ---------------------------------------------------------------- operator stacks

def falloff_of(ops, convars):
    """the volume_falloff, mixer and constant gains of an update stack (pairs of operators)."""
    out = {}
    named = {k: v for k, v in ops if isinstance(v, list)}

    def value(ref):
        if ref is None:
            return None
        ref = ref.strip()
        if ref.startswith('@'):
            name = ref[1:].split('.')[0]
            op = named.get(name)
            if op is None:
                return None
            kind = get(op, 'operator')
            if kind == 'get_convar':
                return convars.get(get(op, 'convar'), 1.0)
            if kind == 'math_float' and get(op, 'apply') == 'mult':
                a, b = value(get(op, 'input1')), value(get(op, 'input2'))
                return a * b if a is not None and b is not None else None
            if kind == 'math_float' and get(op, 'apply') == 'set':
                return value(get(op, 'input1'))
            return None
        return number(ref)

    f = named.get('volume_falloff')
    if f is not None:
        kind = get(f, 'operator')
        if kind == 'calc_falloff_curve':
            out['falloff'] = {'type': 'curve', 'min': value(get(f, 'input_min')), 'max': value(get(f, 'input_max')),
                              'atten': value(get(f, 'input_atten')), 'curve': value(get(f, 'input_curve_amount')),
                              'volumeMin': value(get(f, 'input_volume_min', '0'))}
        elif kind == 'calc_falloff':
            out['falloff'] = {'type': 'level'}
        elif kind is not None:
            out['falloff'] = {'type': kind}
    mixer = named.get('mixer')
    if mixer is not None and get(mixer, 'mixgroup'):
        out['mixgroup'] = get(mixer, 'mixgroup')
    acc = named.get('volume_accumulate')
    if acc is not None:
        gain = 1.0
        for k, v in acc:
            if k.startswith('input') and isinstance(v, str) and not v.strip().startswith('@'):
                n = number(v)
                if n is not None:
                    gain *= n
        out['gain'] = gain
    cue = named.get('snd_cuevolume_convar')
    if cue is not None and get(cue, 'convar'):
        out['volumeConvar'] = get(cue, 'convar')
    return out


def merge_ops(base, override):
    """an entry's update_stack: the imported stack with the entry's own operator settings laid over it."""
    ops = [(k, list(v)) if isinstance(v, list) else (k, v) for k, v in base]
    for k, v in override:
        if k.lower() == 'import_stack' or not isinstance(v, list):
            continue
        for i, (bk, bv) in enumerate(ops):
            if bk == k and isinstance(bv, list):
                merged = [(a, b) for a, b in bv if a not in {x for x, _ in v}] + v
                ops[i] = (bk, merged)
                break
        else:
            ops.append((k, v))
    return ops


# ---------------------------------------------------------------- mixers

def mixers():
    kv = parse_kv(read_text(game_path('scripts/soundmixers.txt')))
    rules = []
    groups = get(kv, 'MixGroups') or []
    raw = read_text(game_path('scripts/soundmixers.txt'))
    block = raw[raw.find('"MixGroups"'):raw.find('"SoundMixers"')]
    for line in block.splitlines():
        line = line.split('//')[0]
        cells = re.findall(r'"([^"]*)"', line)
        if len(cells) >= 6 and cells[0] != 'MixGroups':
            rules.append({'group': cells[0], 'name': cells[1], 'classname': cells[2]})
    del groups
    mix = get(get(kv, 'SoundMixers') or [], 'Default_Mix') or []
    volumes = {}
    text = raw[raw.find('"Default_Mix"'):]
    text = text[:text.find('}')]
    for line in text.splitlines():
        cells = re.findall(r'"([^"]*)"', line.split('//')[0])
        if len(cells) >= 2 and cells[0] != 'Default_Mix':
            volumes[cells[0]] = float(cells[1])
    del mix
    return rules, volumes


# ---------------------------------------------------------------- surfaces and materials

def surfaces():
    out = {}
    manifest = parse_kv(read_text(game_path('scripts/surfaceproperties_manifest.txt')))
    files = get_all(get(manifest, 'surfaceproperties_manifest') or [], 'file')
    raw = {}
    for f in files:
        if not os.path.isfile(game_path(f)):
            continue
        for name, props in parse_kv(read_text(game_path(f))):
            if isinstance(props, list):
                raw[name.lower()] = {k.lower(): v for k, v in props if isinstance(v, str)}

    def resolve(name, depth=0):
        props = raw.get(name, {})
        base = props.get('base')
        merged = dict(resolve(base.lower(), depth + 1)) if base and depth < 16 and base.lower() in raw else {}
        merged.update(props)
        return merged

    for name in raw:
        p = resolve(name)
        out[name] = {'stepleft': p.get('stepleft'), 'stepright': p.get('stepright'),
                     'gamematerial': p.get('gamematerial')}
    return out


def vmt_surfaceprop(text, read):
    kv = parse_kv(text)
    if not kv:
        return None
    shader, body = kv[0]
    if not isinstance(body, list):
        return None
    if shader.lower() == 'patch':
        for k, v in body:
            if k.lower() in ('insert', 'replace') and isinstance(v, list):
                sp = get(v, '$surfaceprop')
                if sp:
                    return sp
        inc = get(body, 'include')
        if inc:
            other = read(inc)
            return vmt_surfaceprop(other, read) if other else None
        return None
    return get(body, '$surfaceprop')


def materials(packed):
    """material path (lower case, no materials/ and .vmt) -> surfaceprop, for the map's own materials."""
    def read(path):
        path = path.replace('\\', '/').lower()
        if path in packed:
            return packed[path].decode('utf-8', errors='replace')
        p = game_path(path)
        return read_text(p) if os.path.isfile(p) else None

    out = {}
    names = set(p for p in packed if p.startswith('materials/') and p.endswith('.vmt'))
    for root, _, files in os.walk(game_path('materials')):
        for f in files:
            if f.lower().endswith('.vmt'):
                names.add(os.path.relpath(os.path.join(root, f), GAME).replace('\\', '/').lower())
    for path in sorted(names):
        text = read(path)
        if text is None:
            continue
        try:
            sp = vmt_surfaceprop(text, read)
        except Exception:                     # a broken material file: no footstep surface for it
            sp = None
        if sp:
            out[path[len('materials/'):-len('.vmt')]] = sp.lower()
    return out


# ---------------------------------------------------------------- the map

def map_contents():
    with open(game_path(MAP), 'rb') as f:
        data = f.read()

    def lump(i):
        off, length = struct.unpack_from('<ii', data, 8 + i * 16)
        return data[off:off + length]

    packed = {}
    pak = lump(40)
    if pak:
        z = zipfile.ZipFile(io.BytesIO(pak))
        for n in z.namelist():
            if n.lower().endswith(('.vmt', '.txt')) or n.lower().startswith('sound/'):
                packed[n.lower()] = z.read(n)
    values = set(re.findall(r'"[^"]*" "([^"]*)"', lump(0).decode('latin1')))
    return packed, values


# ---------------------------------------------------------------- sound files

def wav_to_pcm(data):
    """Microsoft ADPCM (format 2) .wav -> 16-bit PCM .wav; other formats unchanged."""
    if data[:4] != b'RIFF' or data[8:12] != b'WAVE':
        return data
    pos, fmt, chunks = 12, None, []
    while pos + 8 <= len(data):
        cid, size = data[pos:pos + 4], struct.unpack_from('<I', data, pos + 4)[0]
        body = data[pos + 8:pos + 8 + size]
        chunks.append((cid, body))
        if cid == b'fmt ':
            fmt = body
        pos += 8 + size + (size & 1)
    if fmt is None or struct.unpack_from('<H', fmt, 0)[0] != 2:
        return data
    channels, rate = struct.unpack_from('<HI', fmt, 2)
    block_align = struct.unpack_from('<H', fmt, 12)[0]
    ncoef = struct.unpack_from('<H', fmt, 20)[0] if len(fmt) >= 22 else 7
    coefs = [struct.unpack_from('<hh', fmt, 22 + 4 * i) for i in range(ncoef)] if len(fmt) >= 22 + 4 * ncoef else \
        [(256, 0), (512, -256), (0, 0), (192, 64), (240, 0), (460, -208), (392, -232)]
    table = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230]
    raw = next(b for c, b in chunks if c == b'data')
    out = bytearray()
    for start in range(0, len(raw) - 7 * channels + 1, block_align):
        block = raw[start:start + block_align]
        if len(block) < 7 * channels:
            break
        pred = list(block[0:channels])
        o = channels
        delta = list(struct.unpack_from(f'<{channels}h', block, o)); o += 2 * channels
        s1 = list(struct.unpack_from(f'<{channels}h', block, o)); o += 2 * channels
        s2 = list(struct.unpack_from(f'<{channels}h', block, o)); o += 2 * channels
        samples = [[] for _ in range(channels)]
        for c in range(channels):
            samples[c] += [s2[c], s1[c]]
        c1 = [coefs[min(p, len(coefs) - 1)][0] for p in pred]
        c2 = [coefs[min(p, len(coefs) - 1)][1] for p in pred]
        nibbles = []
        for b in block[o:]:
            nibbles += [b >> 4, b & 15]
        for i, nib in enumerate(nibbles):
            c = i % channels
            signed = nib - 16 if nib >= 8 else nib
            p = (s1[c] * c1[c] + s2[c] * c2[c]) // 256 + signed * delta[c]
            p = max(-32768, min(32767, p))
            s2[c], s1[c] = s1[c], p
            delta[c] = max(16, table[nib] * delta[c] // 256)
            samples[c].append(p)
        n = min(len(s) for s in samples)
        for i in range(n):
            for c in range(channels):
                out += struct.pack('<h', samples[c][i])
    fmt_pcm = struct.pack('<HHIIHH', 1, channels, rate, rate * channels * 2, channels * 2, 16)
    body = b'WAVE' + b'fmt ' + struct.pack('<I', len(fmt_pcm)) + fmt_pcm + b'data' + struct.pack('<I', len(out)) + out
    return b'RIFF' + struct.pack('<I', len(body)) + body


def clean_wave(path):
    path = path.replace('\\', '/').lstrip(PREFIX_CHARS).lstrip('/')
    return path.lower()


# ---------------------------------------------------------------- main

def load_entries(files):
    entries, origin = {}, {}
    for path, text in files:
        for name, body in parse_kv(text):
            if not isinstance(body, list) or name.lower() in entries:
                continue
            entries[name.lower()] = (name, body)
            origin[name.lower()] = path
    return entries, origin


def main():
    from cvars import DEFAULT_DLLS, Image, cvars as find_cvars   # noqa: E402 (same folder)

    manifest = parse_kv(read_text(game_path('scripts/game_sounds_manifest.txt')))
    files = []
    for k, v in get(manifest, 'game_sounds_manifest') or []:
        if isinstance(v, str) and os.path.isfile(game_path(v)):
            files.append((v, read_text(game_path(v))))
    music = f'sound/music/{MUSIC_KIT}/game_sounds_music.txt'
    files.append((music, read_text(game_path(music))))
    entries, origin = load_entries(files)

    stacks_kv = parse_kv(read_text(game_path('scripts/sound_operator_stacks.txt')))
    update_stacks = {k: v for k, v in (get(stacks_kv, 'update_stacks') or []) if isinstance(v, list)}

    # convar defaults the stacks read, from the game's binaries
    wanted_cvars = {'snd_gain', 'weapon_sound_falloff_multiplier', 'snd_refdb', 'snd_gain_min', 'snd_gain_max',
                    'snd_roundstart_volume', 'snd_roundend_volume', 'snd_tensecondwarning_volume',
                    'snd_deathcamera_volume', 'snd_mvp_volume', 'snd_menumusic_volume', 'snd_mapobjective_volume',
                    'snd_musicvolume', 'volume', 'snd_dzmusic_volume'}
    convars = {}
    for dll in DEFAULT_DLLS:
        if os.path.isfile(dll):
            for name, default, _ in find_cvars(Image(dll), wanted_cvars):
                try:
                    convars.setdefault(name, float(default))
                except ValueError:
                    pass

    packed, map_values = map_contents()
    rules, mix_volumes = mixers()
    surf = surfaces()
    mats = materials(packed)

    wanted = [re.compile(w + '$', re.I) for w in WANTED]
    names = {key for key in entries if any(w.match(entries[key][0]) for w in wanted)}
    names |= {key for key in entries if origin[key] in WANTED_FILES}
    names |= {v.lower() for v in map_values if v.lower() in entries}
    # footstep names of every surface, so any surface in the map has its steps
    for s in surf.values():
        for foot in ('stepleft', 'stepright'):
            if s[foot]:
                for prefix in ('CT_', 'T_', 'Land_'):
                    if (prefix + s[foot]).lower() in entries:
                        names.add((prefix + s[foot]).lower())

    stack_cache = {}

    def stack_info(name):
        if name not in stack_cache:
            stack_cache[name] = falloff_of(update_stacks.get(name, []), convars)
        return stack_cache[name]

    def mixgroups_for(entry_name, waves):
        out = []
        for r in rules:
            if not r['name']:
                continue
            target = [w for w in waves] + [entry_name.lower()]
            if any(r['name'].lower() in t for t in target):
                out.append({'group': r['group'], 'local': r['classname'] == 'localPlayer'})
        return out

    out_entries, files_needed = {}, set()
    for key in sorted(names):
        name, body = entries[key]
        waves = []
        for k, v in body:
            if k.lower() == 'wave' and isinstance(v, str):
                waves.append(v)
            elif k.lower() == 'rndwave' and isinstance(v, list):
                waves += [w for kk, w in v if kk.lower() == 'wave' and isinstance(w, str)]
        waves = [clean_wave(w) for w in waves]
        waves = [w for w in waves if w and w != 'common/null.wav']
        e = {
            'channel': get(body, 'channel', 'CHAN_AUTO'),
            'volume': number_range(get(body, 'volume', '1'), VOL) or [1, 1],
            'pitch': number_range(get(body, 'pitch', '100'), PITCH) or [100, 100],
            'soundlevel': number(get(body, 'soundlevel', 'SNDLVL_NORM'), SNDLVL),
            'waves': waves,
        }
        attn = get(body, 'CompatibilityAttenuation') or get(body, 'attenuation')
        if attn is not None:
            a = number(attn)
            # ATTN_TO_SNDLVL (soundflags.h): attn ? 50 + 20 / attn : 0
            e['soundlevel'] = 50 + 20 / a if a else 0
        stacks = get(body, 'operator_stacks')
        update = get(stacks, 'update_stack') if isinstance(stacks, list) else None
        if isinstance(update, list):
            base = get(update, 'import_stack') or 'update_default'
            info = falloff_of(merge_ops(update_stacks.get(base, []), update), convars)
            e['stack'] = base
        else:
            info = stack_info('update_default')
            e['stack'] = 'update_default'
        e.update({k: v for k, v in info.items()})
        if 'mixgroup' not in e:
            groups = mixgroups_for(name, waves)
            if groups:
                e['mixgroups'] = groups
        out_entries[name] = e
        files_needed |= set(waves)

    copied, missing = 0, []
    for w in sorted(files_needed):
        src = game_path('sound/' + w)
        data = None
        if os.path.isfile(src):
            with open(src, 'rb') as f:
                data = f.read()
        elif 'sound/' + w in packed:
            data = packed['sound/' + w]
        if data is None:
            missing.append(w)
            continue
        if w.endswith('.wav'):
            data = wav_to_pcm(data)
        dst = os.path.join(OUT_SOUNDS, *w.split('/'))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if not os.path.isfile(dst) or open(dst, 'rb').read() != data:
            with open(dst, 'wb') as f:
                f.write(data)
        copied += 1

    for name, e in out_entries.items():
        e['waves'] = [w for w in e['waves'] if w not in missing]

    used_surfaces = sorted(set(mats.values()) | {'default'})
    result = {
        'source': 'CS:GO sound scripts, exported by tools/export_sounds.py',
        'cvars': convars,
        'mixgroups': mix_volumes,
        'entries': out_entries,
        'surfaces': {s: surf[s] for s in used_surfaces if s in surf},
        'materials': mats,
    }
    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(result, f, indent=1, sort_keys=True)
        f.write('\n')
    print(f'{len(out_entries)} sound entries, {copied} files in {os.path.relpath(OUT_SOUNDS, ROOT)}, '
          f'{len(mats)} materials with a surface')
    for w in missing:
        print('missing:', w)


if __name__ == '__main__':
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    main()
