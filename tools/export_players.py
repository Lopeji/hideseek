"""CS:GO player agents and their animation sets -> web/models/players/ (committed, like the other converted files).

    python tools/export_players.py

Reads the game files in game/csgo (tools/extract_game.py puts them there). Writes:

  <agent>.glb          ctm_gign (seekers, CT) and tm_phoenix (hiders, T): the model's body 0 with its default
                       gloves, skin 0, real textures (base colour, normal map), skinned on all of the model's bones.
                       The bone nodes hold Source local transforms (units, +x forward, +z up); one root node
                       ("source_to_three") turns Source model space into three.js space (metres, +y up, -z forward).
                       scene.extras: bones (name, parent), attachments, the animset it uses.
  animset_ct.json/.bin animset_t.json/.bin: the sequences of models/player/custom_player/animset_<team>.mdl that
                       the player animation of this game needs (moving, crouching, jumping, landing, ladder, lean,
                       aim matrix, deploy and attack of the knife, pistol (Zeus), c4 (health shot) and grenade (Bump
                       Mine) groups), with every animation frame as the file stores it (decoded by tools/srcanim.py),
                       pose parameters, blend grids, pose keys, weight lists, autolayers and activity modifiers.
                       web/js/players.js blends them at run time the way Source's bone setup does.
  light_<map>.json     the light a model receives in the map, as Source lights models: the leaf ambient cubes of
                       the .bsp (with tools/vbsp.py's Light, as the map's props get it), sampled on a grid, six
                       colours a cell in three.js axes (+x -x +y -y +z -z), stored like the map's light (gamma,
                       half brightness: the shader doubles it).
  w_<item>.glb         the third-person item models (w_knife_default_ct/t, w_eq_taser, w_eq_healthshot,
                       w_eq_bumpmine): their mesh in the space of the bone they follow on the player (bonemerge),
                       scene.extras.bone names that bone.

The .bin is little-endian: int16 quaternions (x y z w times 32767) then float32 positions; the .json gives, per
animation and bone, where its track starts and whether it has one value or one per frame.
"""
import json
import os
import re
import struct
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcanim  # noqa: E402
import srcmodel  # noqa: E402
from glb import GLB  # noqa: E402
import vbsp  # noqa: E402
from vbsp import decode_vtf, parse_vmt  # noqa: E402

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
GAME = os.path.join(ROOT, 'game', 'csgo')
OUT = os.path.join(ROOT, 'web', 'models', 'players')
UNIT = 0.0254
# Source (x forward, y left, z up) -> three.js (x right, y up, -z forward): (x, y, z) -> (-y, z, -x)
TO_THREE = np.array([[0, -1, 0], [0, 0, 1], [-1, 0, 0]], 'f8')
TEXTURE_CAP = 1024

AGENTS = {
    'ctm_gign': ('models/player/custom_player/legacy/ctm_gign.mdl', 'animset_ct'),
    'tm_phoenix': ('models/player/custom_player/legacy/tm_phoenix.mdl', 'animset_t'),
}
ITEMS = ['w_knife_default_ct', 'w_knife_default_t', 'w_eq_taser', 'w_eq_healthshot', 'w_eq_bumpmine']

# sequences of the animset that belong to weapon groups this game has no item of, or that it never plays
SKIP = re.compile(r'^(rifle|sniper|shotgun|smg|heavy|shield)_|^(rom|rom_skin|surrender|parachute|parachute_dir|'
                  r'deathpose_lowviolence)$|^(death_pose|c4_defus|s_defuse)')


# ------------------------------------------------------------------ materials

def find_file(rel):
    """A game file by path, case-insensitively (the copies keep Valve's mixed case)."""
    here = GAME
    for part in rel.replace('\\', '/').strip('/').split('/'):
        if not os.path.isdir(here):
            return None
        names = {n.lower(): n for n in os.listdir(here)}
        if part.lower() not in names:
            return None
        here = os.path.join(here, names[part.lower()])
    return here if os.path.isfile(here) else None


def read_vmt(rel):
    path = find_file('materials/' + rel + ('' if rel.endswith('.vmt') else '.vmt'))
    if not path:
        return None
    text = open(path, encoding='utf-8', errors='replace').read()
    out = parse_vmt(text)
    shader = re.match(r'\s*"?(\w+)"?', text)
    out['__shader'] = shader.group(1).lower() if shader else ''
    inc = re.search(r'"include"\s+"([^"]+)"', text)
    if inc:                                            # a "patch" material: its keys over the included ones
        base = read_vmt(re.sub(r'^materials/', '', inc.group(1).replace('\\', '/')))
        if base:
            out = {**base, **out}
    return out


def material_of(mdl, name):
    """(vmt dict, material path) of a model texture name, looked up in the model's $cdmaterials."""
    for folder in mdl.cdmaterials:
        rel = (folder.replace('\\', '/') + name).strip('/')
        vmt = read_vmt(rel)
        if vmt is not None:
            return vmt, rel
    return None, name


def texture(rel, cap=TEXTURE_CAP):
    path = find_file('materials/' + rel.replace('\\', '/') + ('' if rel.endswith('.vtf') else '.vtf'))
    if not path:
        print('  missing texture', rel)
        return None
    im = decode_vtf(open(path, 'rb').read())
    w, h = im.size
    k = cap / max(w, h)
    if k < 1:
        im = im.resize((max(1, round(w * k)), max(1, round(h * k))), Image.LANCZOS)
    return im


def sampler(g):
    if not g.j['samplers']:
        g.sampler(9729, 9987)
    return 0


def add_material(g, mdl, name, cache):
    if name in cache:
        return cache[name]
    vmt, rel = material_of(mdl, name)
    mat = {'name': name, 'pbrMetallicRoughness': {'metallicFactor': 0.0, 'roughnessFactor': 0.8},
           'extras': {'path': rel}}
    if vmt is None:
        print('  missing material', name)
    else:
        mat['extras']['shader'] = vmt['__shader']
        base = vmt.get('basetexture')
        translucent = vmt.get('translucent', '0') not in ('0', '')
        if base:
            im = texture(base)
            if im is not None:
                if translucent:
                    mat['alphaMode'] = 'BLEND'
                    tex = g.texture(im, sampler(g), name=base)
                else:
                    tex = g.texture(im.convert('RGB'), sampler(g), name=base, jpeg=True)
                mat['pbrMetallicRoughness']['baseColorTexture'] = {'index': tex}
        bump = vmt.get('bumpmap')
        if bump:
            im = texture(bump)
            if im is not None:
                mat['normalTexture'] = {'index': g.texture(im.convert('RGB'), sampler(g), name=bump)}
        for key in ('phong', 'phongboost', 'phongexponent', 'rimlight', 'rimlightboost', 'rimlightexponent',
                    'envmaptint', 'translucent'):
            if key in vmt:
                mat['extras'][key] = vmt[key]
    g.j['materials'].append(mat)
    cache[name] = len(g.j['materials']) - 1
    return cache[name]


# ------------------------------------------------------------------ models

def export_agent(name, rel, animset):
    mdl_path = os.path.join(GAME, *rel.split('/'))
    main = srcanim.File(mdl_path)
    mdl, meshes = srcmodel.load_skinned(mdl_path)
    bones = main.bones
    g = GLB('hideseek export_players.py')
    g.j['skins'] = []
    root = {'name': 'source_to_three', 'rotation': [float(v) for v in srcanim.mquat(TO_THREE)],
            'scale': [UNIT] * 3, 'children': []}
    g.j['nodes'].append(root)
    first = len(g.j['nodes'])
    for b in bones:
        g.j['nodes'].append({'name': b['name'], 'translation': [float(v) for v in b['pos']],
                             'rotation': [float(v) for v in b['quat'] / np.linalg.norm(b['quat'])]})
    for i, b in enumerate(bones):
        parent = root if b['parent'] < 0 else g.j['nodes'][first + b['parent']]
        parent.setdefault('children', []).append(first + i)
    # inverse bind matrices: Source's poseToBone (model space -> bone space), column-major 4x4
    inv = np.zeros((len(bones), 4, 4), 'f4')
    for i, b in enumerate(bones):
        m = np.eye(4)
        m[:3, :] = b['poseToBone']
        inv[i] = m.T
    g.j['skins'].append({'joints': list(range(first, first + len(bones))), 'skeleton': first,
                         'inverseBindMatrices': g.accessor(inv.reshape(-1, 16), target=None)})
    cache, prims = {}, []
    for m in meshes:
        joints = np.zeros((len(m['joints']), 4), np.uint16)
        joints[:, :3] = m['joints']
        weights = np.zeros((len(m['weights']), 4), 'f4')
        weights[:, :3] = m['weights']
        attrs = {'POSITION': g.accessor(m['positions'], minmax=True), 'NORMAL': g.accessor(m['normals']),
                 'TEXCOORD_0': g.accessor(m['uvs']), 'JOINTS_0': g.accessor(joints),
                 'WEIGHTS_0': g.accessor(weights)}
        prims.append({'attributes': attrs,
                      'indices': g.accessor(m['tris'].reshape(-1).astype(np.uint32), target=34963),
                      'material': add_material(g, mdl, m['material'], cache)})
    g.j['meshes'].append({'name': name, 'primitives': prims})
    g.j['nodes'].append({'name': name + '_mesh', 'mesh': 0, 'skin': 0})
    root['children'].append(len(g.j['nodes']) - 1)
    g.j['scenes'][0]['nodes'] = [0]
    g.j['scenes'][0]['extras'] = {
        'source': rel, 'animset': animset,
        'bones': [{'name': b['name'], 'parent': b['parent']} for b in bones],
        'attachments': [{'name': a['name'], 'bone': a['bone'], 'local': a['local'].reshape(-1).tolist()}
                        for a in main.attachments],
    }
    path = os.path.join(OUT, name + '.glb')
    g.write(path)
    print('wrote', os.path.relpath(path, ROOT), os.path.getsize(path) // 1024, 'KB')


def export_item(name, player_bones):
    """A w_ model as a rigid mesh in the space of the player bone it follows. Source bonemerge: an item bone
    with the name of a player bone takes that bone's transform, the others hang under it at their bind pose."""
    rel = 'models/weapons/%s.mdl' % name
    mdl, meshes = srcmodel.load_skinned(os.path.join(GAME, *rel.split('/')))
    bones = mdl.bones
    g = GLB('hideseek export_players.py')
    cache, prims, follow = {}, [], None
    for m in meshes:
        used, counts = np.unique(m['joints'][m['weights'] > 0], return_counts=True)
        anchor = int(used[int(np.argmax(counts))])
        while anchor >= 0 and bones[anchor]['name'] not in player_bones:
            anchor = bones[anchor]['parent']
        if anchor < 0:
            raise ValueError('%s: no bone of the item is a player bone' % name)
        if follow not in (None, bones[anchor]['name']):
            raise ValueError('%s: the item follows two bones' % name)
        follow = bones[anchor]['name']
        to_bone = bones[anchor]['poseToBone']
        pos = m['positions'].astype('f8') @ to_bone[:, :3].T + to_bone[:, 3]
        nrm = m['normals'].astype('f8') @ to_bone[:, :3].T
        nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
        attrs = {'POSITION': g.accessor(pos.astype('f4'), minmax=True), 'NORMAL': g.accessor(nrm.astype('f4')),
                 'TEXCOORD_0': g.accessor(m['uvs'])}
        prims.append({'attributes': attrs,
                      'indices': g.accessor(m['tris'].reshape(-1).astype(np.uint32), target=34963),
                      'material': add_material(g, mdl, m['material'], cache)})
    g.j['meshes'].append({'name': name, 'primitives': prims})
    g.j['nodes'].append({'name': name, 'mesh': 0})          # units, in the axes of the bone it follows
    g.j['scenes'][0]['nodes'] = [0]
    g.j['scenes'][0]['extras'] = {'source': rel, 'bone': follow}
    path = os.path.join(OUT, name + '.glb')
    g.write(path)
    print('wrote', os.path.relpath(path, ROOT), os.path.getsize(path) // 1024, 'KB, follows', follow)


# ------------------------------------------------------------------ animation sets

def _seq_offset(f, k):
    return srcanim._i(f.d, 192) + k * 212


def posekeys(f, seq):
    """The pose parameter value of each grid column / row, when the sequence has them (mstudioseqdesc posekey)."""
    o = _seq_offset(f, seq.local_index)
    k = srcanim._i(f.d, o + 160)
    if not k:
        return None
    g0, g1 = seq.grid
    keys = struct.unpack_from('<%df' % (g0 + g1), f.d, o + k)
    return [list(keys[:g0]), list(keys[g0:])]


def cyclepose(f, seq):
    p = srcanim._i(f.d, _seq_offset(f, seq.local_index) + 180)
    return f.poseparams[p]['name'] if seq.flags & srcanim.STUDIO_CYCLEPOSE and 0 <= p < len(f.poseparams) else None


def movement(f, k):
    """Distance (units) the animation travels in one cycle: the end of its last movement block (ground moves
    along x / y, ladder climbs along z)."""
    a = f.anims[k]
    if not a['nmovements']:
        return 0.0
    last = a['offset'] + a['movementindex'] + (a['nmovements'] - 1) * 44
    return float(np.linalg.norm(struct.unpack_from('<3f', f.d, last + 32)))


def export_animset(name):
    rel = 'models/player/custom_player/%s.mdl' % name
    f = srcanim.File(os.path.join(GAME, *rel.split('/')))
    wanted = [s for s in f.sequences if not SKIP.search(s.label)]
    keep = {s.local_index for s in wanted}
    todo = list(wanted)
    while todo:                                        # autolayers come along
        for al in todo.pop().autolayers:
            child = f.sequences[al['sequence']]
            if child.local_index not in keep:
                keep.add(child.local_index)
                wanted.append(child)
                todo.append(child)
    wanted.sort(key=lambda s: s.local_index)
    seq_index = {s.local_index: i for i, s in enumerate(wanted)}

    anim_index, anims, rot_chunks, pos_chunks = {}, [], [], []
    rot_len = pos_len = 0
    for s in wanted:
        for k in map(int, s.anims.flat):
            if k in anim_index:
                continue
            a = f.anims[k]
            frames = max(1, a['frames'])
            poses, got_any = [], np.zeros(len(f.bones), bool)
            if not a['flags'] & srcanim.STUDIO_ALLZEROS:
                for fr in range(frames):
                    p, q, got = f.anim_frame(k, fr)
                    poses.append((p, q))
                    got_any |= got
            tracks = []
            for b in np.nonzero(got_any)[0]:
                qs = np.array([q[b] / np.linalg.norm(q[b]) for _, q in poses])
                for i in range(1, len(qs)):            # one hemisphere along the track
                    if qs[i] @ qs[i - 1] < 0:
                        qs[i] = -qs[i]
                ps = np.array([p[b] for p, _ in poses])
                rconst = np.abs(qs - qs[0]).max() < 2e-5
                pconst = np.abs(ps - ps[0]).max() < 1e-4
                rq = np.round((qs[:1] if rconst else qs) * 32767).astype('<i2')
                pp = (ps[:1] if pconst else ps).astype('<f4')
                tracks.append([int(b), rot_len, 0 if rconst else 1, pos_len, 0 if pconst else 1])
                rot_chunks.append(rq.tobytes())
                pos_chunks.append(pp.tobytes())
                rot_len += rq.size
                pos_len += pp.size
            anim_index[k] = len(anims)
            anims.append({'name': a['name'], 'fps': a['fps'], 'frames': frames,
                          'delta': bool(a['flags'] & srcanim.STUDIO_DELTA),
                          'allzeros': bool(a['flags'] & srcanim.STUDIO_ALLZEROS),
                          'distance': movement(f, k), 'tracks': tracks})
    sequences = []
    for s in wanted:
        sequences.append({
            'label': s.label, 'activity': s.activity, 'actweight': s.actweight, 'flags': s.flags,
            'fadein': s.fadein, 'fadeout': s.fadeout, 'grid': list(s.grid),
            'anims': [[anim_index[int(k)] for k in row] for row in s.anims],   # [axis-1 index][axis-0 index]
            'params': [f.poseparams[p]['name'] if 0 <= p < len(f.poseparams) else None for p in s.paramindex],
            'paramstart': list(map(float, s.paramstart)), 'paramend': list(map(float, s.paramend)),
            'posekeys': posekeys(f, s), 'cyclepose': cyclepose(f, s),
            'weights': [round(float(w), 4) for w in s.weights],
            'autolayers': [{'sequence': seq_index[al['sequence']],
                            'pose': f.poseparams[al['pose']]['name'] if 0 <= al['pose'] < len(f.poseparams) else None,
                            'flags': al['flags'], 'start': al['start'], 'peak': al['peak'], 'tail': al['tail'],
                            'end': al['end']} for al in s.autolayers],
            'modifiers': [m.lower() for m in s.activity_modifiers],
            'events': [{'cycle': e.cycle, 'name': e.name, 'options': e.options} for e in s.events],
        })
    rot, pos = b''.join(rot_chunks), b''.join(pos_chunks)
    pad = -len(rot) % 4
    head = {
        'source': rel,
        'bones': [{'name': b['name'], 'parent': b['parent']} for b in f.bones],
        'poseparams': [{'name': p['name'], 'start': p['start'], 'end': p['end'], 'loop': p['loop']}
                       for p in f.poseparams],
        'sequences': sequences, 'anims': anims,
        'bin': {'rotations': [0, rot_len], 'positions': [len(rot) + pad, pos_len]},
    }
    with open(os.path.join(OUT, name + '.bin'), 'wb') as out:
        out.write(rot + b'\0' * pad + pos)
    with open(os.path.join(OUT, name + '.json'), 'w') as out:
        json.dump(head, out, separators=(',', ':'))
    print('wrote', name, len(sequences), 'sequences', len(anims), 'animations',
          (len(rot) + len(pos)) // 1024, 'KB data')


# ------------------------------------------------------------------ light for models in the map

LIGHT_STEP = (64, 64, 48)          # grid spacing in Source units (x, y, z)
# three.js axes +x -x +y -y +z -z as Source directions: three (x, y, z) = Source (x, z, -y)
THREE_AXES = np.array([[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, 1, 0]], float)


def export_light(name):
    import base64
    bsp = vbsp.Bsp(os.path.join(GAME, 'maps', name + '.bsp'))
    light = vbsp.Light(bsp)
    lo = np.array(bsp.models[0][0:3], float)
    hi = np.array(bsp.models[0][3:6], float)
    step = np.array(LIGHT_STEP, float)
    dims = np.ceil((hi - lo) / step).astype(int) + 1
    cells = np.zeros((dims[2], dims[1], dims[0], 18), np.uint8)
    have = np.zeros((dims[2], dims[1], dims[0]), np.uint8)
    for k in range(dims[2]):
        for j in range(dims[1]):
            for i in range(dims[0]):
                p = lo + step * (i, j, k)
                if light.cube(p) is None:
                    continue
                cells[k, j, i] = np.round(light.at(p, THREE_AXES).reshape(-1) * 255).astype(np.uint8)
                have[k, j, i] = 1
    head = {'map': name, 'source': 'maps/%s.bsp' % name,
            'origin': lo.tolist(), 'step': step.tolist(), 'dims': dims.tolist(),
            'order': 'z, y, x (Source axes); per cell 6 colours x rgb, three.js axes +x -x +y -y +z -z',
            'cells': base64.b64encode(cells.tobytes()).decode(), 'have': base64.b64encode(have.tobytes()).decode()}
    path = os.path.join(OUT, 'light_%s.json' % name)
    with open(path, 'w') as out:
        json.dump(head, out, separators=(',', ':'))
    print('wrote', os.path.relpath(path, ROOT), int(have.sum()), 'of', have.size, 'cells lit',
          os.path.getsize(path) // 1024, 'KB')


def main():
    os.makedirs(OUT, exist_ok=True)
    player_bones = set()
    for name, (rel, animset) in AGENTS.items():
        export_agent(name, rel, animset)
        player_bones |= {b['name'] for b in srcanim.File(os.path.join(GAME, *rel.split('/'))).bones}
    for item in ITEMS:
        export_item(item, player_bones)
    for animset in sorted({a for _, a in AGENTS.values()}):
        export_animset(animset)
    if os.path.exists(os.path.join(GAME, 'maps', 'seek_house.bsp')):
        export_light('seek_house')


if __name__ == '__main__':
    main()
