"""CS:GO item models -> web/models/*.glb: first-person viewmodels with all their sequences, the arms
(glove + sleeve) that CS:GO bone-merges onto them, and the world models of the items.

    python tools/export_models.py [game/csgo folder] [output folder]

Every file is read from game/csgo (see tools/extract_game.py); nothing is drawn or animated by hand.

Layout of each .glb
  - node 'source': rotation Source -> glTF (Source +x forward, +y left, +z up -> glTF -z, -x, +y) and
    scale 0.0254 (units -> metres). Its children are the model's root bones; every bone node holds its
    local transform in Source units, so animations are the decoded values unchanged.
    For a viewmodel this frame is the camera's: put the scene at the eye, looking down -z, and you have
    Source's viewmodel placement (origin at the eye, angles = view angles).
  - one skinned mesh node at the top level (glTF ignores its transform); inverse bind matrices are the
    .mdl's poseToBone, vertex positions are in Source model units.
  - animations: one per sequence, named by the sequence label, keyed at every frame (t = frame / fps). Every
    animation drives every bone that moves in any of them, so cross-fades never fall back to the bind pose.
    animation.extras = {activity, actweight, fps, frames, duration, looping, snap, fadein, fadeout,
                        events: [{cycle, time, name, options}]}
  - scene.extras = {model, sequences: {label: extras}, activities: {ACT: [labels]}, merge: bone names}
Arms files (v_arms_ct.glb, v_arms_t.glb) hold the glove and sleeve meshes on the glove's skeleton in its
'idle' pose. web/js/viewmodel.js bone-merges them as Source does (C_BaseAnimating with EF_BONEMERGE):
each arm bone whose name the weapon model has takes that bone's world matrix; the other arm bones
(clavicles, upper arms, the spine) follow their parent with their own local pose.

Arms (client.dll s_playerViewmodelArmConfigs, read from the game binary; items_game.txt has the
'ct_gloves' / 't_gloves' econ items but the legacy agents' table overrides the glove model):
  ctm_gign:   glove v_glove_hardknuckle_blue.mdl, sleeve v_sleeve_gign.mdl, skin tone 0
  tm_phoenix: glove v_glove_fullfinger.mdl, no sleeve, skin tone 0

Materials: Source's phong shading has no exact glTF equivalent. The base texture is used as is; the
normal map has its green channel flipped (Source maps are Y-down); roughness comes from the phong
exponent (texture red channel * 149 + 1, or $phongexponent) masked by the phong mask, metalness from
$phongalbedotint. This is an approximation; envmaps and rim lights are not carried over.
"""
import json
import os
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcanim  # noqa: E402
import srcmodel  # noqa: E402
from glb import GLB  # noqa: E402
from vbsp import decode_vtf, parse_vmt, truthy  # noqa: E402

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
GAME = os.path.join(ROOT, 'game', 'csgo')
OUT = os.path.join(ROOT, 'web', 'models')
UNIT = 0.0254
TO_GLTF = np.array([[0, -1, 0], [0, 0, 1], [-1, 0, 0]], 'f8')
TEXTURE_CAP = 1024

VIEWMODELS = {
    'v_knife_ct': 'models/weapons/v_knife_default_ct.mdl',
    'v_knife_t': 'models/weapons/v_knife_default_t.mdl',
    'v_taser': 'models/weapons/v_eq_taser.mdl',
    'v_healthshot': 'models/weapons/v_healthshot.mdl',
    'v_bumpmine': 'models/weapons/v_bumpmine.mdl',
}
ARMS = {
    'v_arms_ct': ('models/weapons/v_models/arms/glove_hardknuckle/v_glove_hardknuckle_blue.mdl',
                  'models/weapons/v_models/arms/gign/v_sleeve_gign.mdl'),
    'v_arms_t': ('models/weapons/v_models/arms/glove_fullfinger/v_glove_fullfinger.mdl', None),
}
WORLDMODELS = {
    'w_knife_ct': 'models/weapons/w_knife_default_ct.mdl',
    'w_knife_t': 'models/weapons/w_knife_default_t.mdl',
    'w_knife_ct_dropped': 'models/weapons/w_knife_default_ct_dropped.mdl',
    'w_knife_t_dropped': 'models/weapons/w_knife_default_t_dropped.mdl',
    'w_taser': 'models/weapons/w_eq_taser.mdl',
    'w_healthshot': 'models/weapons/w_eq_healthshot.mdl',
    'w_healthshot_dropped': 'models/weapons/w_eq_healthshot_dropped.mdl',
    'w_bumpmine': 'models/weapons/w_eq_bumpmine.mdl',
    'w_bumpmine_dropped': 'models/weapons/w_eq_bumpmine_dropped.mdl',
}


# ------------------------------------------------------------------ materials

def _game_file(game, rel):
    p = os.path.join(game, *rel.replace('\\', '/').lower().split('/'))
    if os.path.exists(p):
        return p
    # the extractor keeps the game's own case; search case-insensitively
    folder, name = os.path.split(rel.replace('\\', '/'))
    d = game
    for part in folder.split('/'):
        if not part:
            continue
        found = [e for e in os.listdir(d) if e.lower() == part.lower()] if os.path.isdir(d) else []
        if not found:
            return None
        d = os.path.join(d, found[0])
    found = [e for e in os.listdir(d) if e.lower() == name.lower()] if os.path.isdir(d) else []
    return os.path.join(d, found[0]) if found else None


def _vtf(game, name):
    if not name:
        return None
    p = _game_file(game, 'materials/' + name.replace('\\', '/') + ('' if name.lower().endswith('.vtf') else '.vtf'))
    if p is None:
        print('    missing texture', name)
        return None
    with open(p, 'rb') as f:
        return decode_vtf(f.read())


def _cap(im):
    w, h = im.size
    k = TEXTURE_CAP / max(w, h)
    if k >= 1:
        return im
    size = (max(1, int(w * k)), max(1, int(h * k)))
    # channel by channel: Pillow resizes RGBA premultiplied, which wipes the colour where alpha (a phong
    # mask here, not opacity) is 0
    return Image.merge(im.mode, [c.resize(size, Image.LANCZOS) for c in im.split()])


def find_vmt(game, mdl, texture):
    for folder in mdl.cdmaterials:
        p = _game_file(game, 'materials/' + folder.replace('\\', '/').strip('/') + '/' + texture + '.vmt')
        if p:
            return p
    return None


def load_material(game, mdl, texture):
    """{'name', 'shader', 'base', 'normal', 'orm', 'rough', 'metal'} with PIL images (or None)."""
    vmt_path = find_vmt(game, mdl, texture)
    out = {'name': texture, 'shader': '', 'base': None, 'normal': None, 'orm': None, 'rough': 0.8, 'metal': 0.0,
           'vmt': None}
    if vmt_path is None:
        print('    missing material', texture)
        return out
    text = open(vmt_path, encoding='latin-1').read()
    out['shader'] = text.strip().split(None, 1)[0].strip('"').lower()
    vmt = parse_vmt(text)
    out['vmt'] = os.path.relpath(vmt_path, game).replace('\\', '/')
    base = _vtf(game, vmt.get('basetexture'))
    normal = _vtf(game, vmt.get('bumpmap'))
    if normal is not None and 'flat_normal' in vmt.get('bumpmap', ''):
        normal = None
    if base is not None:
        out['base'] = _cap(base.convert('RGBA'))
    if normal is not None:
        n = np.asarray(normal.convert('RGBA')).copy()
        normal_alpha = n[..., 3]
        n[..., 1] = 255 - n[..., 1]
        out['normal'] = _cap(Image.fromarray(np.ascontiguousarray(n[..., :3]), 'RGB'))
    else:
        normal_alpha = None
    phong = truthy(vmt, 'phong') or 'phongexponenttexture' in vmt
    if out['shader'] == 'character':
        out['rough'] = 0.55
    elif not phong:
        out['rough'] = 0.85
    else:
        # phong exponent -> roughness; the phong mask (specular amount) widens it where there is no shine
        size = out['base'].size if out['base'] is not None else (256, 256)
        exp_tex = _vtf(game, vmt.get('phongexponenttexture'))
        if exp_tex is not None:
            e = np.asarray(exp_tex.convert('RGB').resize(size, Image.BILINEAR)).astype('f4') / 255
            exponent, tintmask = 1 + 149 * e[..., 0], e[..., 1]
        else:
            exponent = np.full(size[::-1], float(vmt.get('phongexponent', 5) or 5), 'f4')
            tintmask = np.ones(size[::-1], 'f4')
        if truthy(vmt, 'basemapalphaphongmask') or truthy(vmt, 'basealphaphongmask'):
            mask = np.asarray(out['base'])[..., 3].astype('f4') / 255 if out['base'] is not None else 1.0
        elif truthy(vmt, 'basemapluminancephongmask') and out['base'] is not None:
            mask = np.asarray(out['base'].convert('L')).astype('f4') / 255
        elif normal_alpha is not None and not truthy(vmt, 'normalmapalphaenvmapmask'):
            mask = np.asarray(Image.fromarray(normal_alpha).resize(size, Image.BILINEAR)).astype('f4') / 255
        else:
            mask = 1.0
        mask = np.clip(mask * min(float(vmt.get('phongboost', 1) or 1), 2.0), 0, 1)
        rough = np.sqrt(np.sqrt(2 / (exponent + 2)))
        rough = rough * mask + 1.0 * (1 - mask)
        metal = (tintmask * mask * 0.9) if truthy(vmt, 'phongalbedotint') else np.zeros_like(rough)
        orm = np.stack([np.ones_like(rough), rough, metal * np.ones_like(rough)], -1)
        out['orm'] = _cap(Image.fromarray((orm * 255).clip(0, 255).astype(np.uint8), 'RGB'))
        out['rough'], out['metal'] = 1.0, 1.0
    return out


# ------------------------------------------------------------------ glb

class Writer:
    def __init__(self, name):
        self.g = GLB('hideseek export_models.py')
        self.g.j['skins'], self.g.j['animations'] = [], []
        self.name = name
        self.sampler = None
        self.materials = {}
        q = srcanim.mquat(TO_GLTF)
        self.root = self.node({'name': 'source', 'rotation': q.tolist(), 'scale': [UNIT] * 3})
        self.g.j['scenes'][0]['nodes'] = [self.root]

    def node(self, n):
        self.g.j['nodes'].append(n)
        return len(self.g.j['nodes']) - 1

    def skeleton(self, bones, pos, quat):
        """Bone nodes (Source local transforms), parents first; returns their node indices."""
        idx = []
        for i, b in enumerate(bones):
            k = self.node({'name': b['name'], 'translation': [float(v) for v in pos[i]],
                           'rotation': [float(v) for v in quat[i] / np.linalg.norm(quat[i])]})
            idx.append(k)
            parent = self.root if b['parent'] < 0 else idx[b['parent']]
            self.g.j['nodes'][parent].setdefault('children', []).append(k)
        return idx

    def texture(self, image, jpeg=True):
        if self.sampler is None:
            self.sampler = self.g.sampler(9729, 9987)
        return self.g.texture(image.convert('RGB'), self.sampler, jpeg=jpeg)

    def material(self, m):
        if m['name'] in self.materials:
            return self.materials[m['name']]
        pbr = {'metallicFactor': m['metal'], 'roughnessFactor': m['rough']}
        if m['base'] is not None:
            pbr['baseColorTexture'] = {'index': self.texture(m['base'])}
        if m['orm'] is not None:
            pbr['metallicRoughnessTexture'] = {'index': self.texture(m['orm'])}
        entry = {'name': m['name'], 'pbrMetallicRoughness': pbr,
                 'extras': {'shader': m['shader'], 'vmt': m['vmt']}}
        if m['normal'] is not None:
            entry['normalTexture'] = {'index': self.texture(m['normal'])}
        self.g.j['materials'].append(entry)
        self.materials[m['name']] = len(self.g.j['materials']) - 1
        return self.materials[m['name']]

    def skinned_mesh(self, name, parts, joints_nodes, inverse_binds):
        """parts: [(material dict, srcmodel skinned part)]; joints index into joints_nodes."""
        g = self.g
        ibm = np.array([np.vstack([m, [0, 0, 0, 1]]).T.reshape(16) for m in inverse_binds], 'f4')
        skin = len(g.j['skins'])
        g.j['skins'].append({'joints': list(joints_nodes), 'inverseBindMatrices': g.accessor(ibm, None),
                             'skeleton': self.root})
        prims = []
        for mat, p in parts:
            if not len(p['tris']):
                continue
            pad = [(0, 0), (0, 4 - p['joints'].shape[1])]
            attrs = {'POSITION': g.accessor(p['positions'].astype('f4'), minmax=True),
                     'NORMAL': g.accessor(p['normals'].astype('f4')),
                     'TEXCOORD_0': g.accessor(p['uvs'].astype('f4')),
                     'JOINTS_0': g.accessor(np.pad(p['joints'], pad).astype(np.uint8)),
                     'WEIGHTS_0': g.accessor(np.pad(p['weights'], pad).astype('f4'))}
            index = p['tris'].reshape(-1)
            index = index.astype(np.uint16) if len(p['positions']) < 65535 else index.astype(np.uint32)
            prims.append({'attributes': attrs, 'material': self.material(mat), 'indices': g.accessor(index, 34963)})
        g.j['meshes'].append({'name': name, 'primitives': prims})
        k = self.node({'name': name, 'mesh': len(g.j['meshes']) - 1, 'skin': skin})
        g.j['scenes'][0]['nodes'].append(k)
        return k

    def animations(self, nodes, clips):
        """clips: [(name, times, [(pos Nx3, quat Nx4)], extras)]; every clip drives every moving bone."""
        g = self.g
        n = len(nodes)
        # align quaternion signs over time and find the bones that move in any clip
        prepared = []
        moving_t, moving_r = np.zeros(n, bool), np.zeros(n, bool)
        rest_p = np.array([g.j['nodes'][k]['translation'] for k in nodes])
        rest_q = np.array([g.j['nodes'][k]['rotation'] for k in nodes])
        for name, times, frames, extras in clips:
            P = np.array([f[0] for f in frames])            # F x N x 3
            Q = np.array([f[1] for f in frames])            # F x N x 4
            Q /= np.linalg.norm(Q, axis=-1, keepdims=True)
            if (Q[0] * rest_q).sum(-1).min() < 0:
                Q[0] = np.where(((Q[0] * rest_q).sum(-1) < 0)[:, None], -Q[0], Q[0])
            for k in range(1, len(Q)):
                Q[k] = np.where(((Q[k] * Q[k - 1]).sum(-1) < 0)[:, None], -Q[k], Q[k])
            moving_t |= (np.abs(P - rest_p[None]) > 1e-4).any(axis=(0, 2))
            moving_r |= (1 - np.abs((Q * rest_q[None]).sum(-1)) > 1e-7).any(axis=0)
            prepared.append((name, np.asarray(times, 'f4'), P, Q, extras))
        for name, times, P, Q, extras in prepared:
            samplers, channels = [], []
            t_acc = g.accessor(times, None, minmax=True)
            t_one = None
            for kind, moving, V in (('translation', moving_t, P), ('rotation', moving_r, Q)):
                for i in np.nonzero(moving)[0]:
                    values = V[:, i]
                    acc_in = t_acc
                    if len(values) > 1 and np.allclose(values, values[0], atol=1e-6):
                        if t_one is None:
                            t_one = g.accessor(times[:1], None, minmax=True)
                        acc_in, values = t_one, values[:1]
                    samplers.append({'input': acc_in, 'output': g.accessor(values.astype('f4'), None),
                                     'interpolation': 'LINEAR'})
                    channels.append({'sampler': len(samplers) - 1, 'target': {'node': int(nodes[i]), 'path': kind}})
            if not channels:                                  # keep the clip (its timing and events matter)
                samplers.append({'input': t_acc, 'output': g.accessor(np.tile(rest_q[:1], (len(times), 1)).astype('f4'),
                                                                       None)})
                channels.append({'sampler': 0, 'target': {'node': int(nodes[0]), 'path': 'rotation'}})
            g.j['animations'].append({'name': name, 'samplers': samplers, 'channels': channels, 'extras': extras})

    def write(self, path, extras):
        self.g.j['scenes'][0]['extras'] = extras
        if not self.g.j['animations']:
            del self.g.j['animations']
        self.g.write(path)


# ------------------------------------------------------------------ models

def sequence_extras(s):
    return {'activity': s.activity, 'actweight': s.actweight, 'fps': s.fps, 'frames': s.frames,
            'duration': round(s.duration, 6), 'looping': s.looping, 'snap': bool(s.flags & srcanim.STUDIO_SNAP),
            'delta': s.delta, 'fadein': round(s.fadein, 4), 'fadeout': round(s.fadeout, 4),
            'events': [{'cycle': round(e.cycle, 5), 'time': round(e.cycle * s.duration, 4), 'name': e.name,
                        'options': e.options} for e in s.events],
            'file': os.path.basename(s.model.path)}


def model_parts(game, mdl_path):
    mdl, parts = srcmodel.load_skinned(mdl_path)
    cache = {}
    out = []
    for p in parts:
        if p['material'] not in cache:
            cache[p['material']] = load_material(game, mdl, p['material'])
        out.append((cache[p['material']], p))
    return mdl, out


def export_animated(game, rel, out_path, sequences=True):
    """A model with its skeleton, mesh and (optionally) every sequence."""
    path = os.path.join(game, rel)
    model = srcanim.load(path, game)
    mdl, parts = model_parts(game, path)
    w = Writer(os.path.basename(out_path))
    first = model.sequences[0] if model.sequences else None
    pose = model.pose(first, 0) if first is not None and not first.delta else model.bind()
    nodes = w.skeleton(model.bones, *pose)
    w.skinned_mesh(os.path.splitext(os.path.basename(rel))[0], parts, nodes,
                   [b['poseToBone'] for b in mdl.bones])
    clips, table, acts = [], {}, {}
    if sequences:
        for s in model.sequences:
            frames = [model.pose(s, f) for f in range(max(s.frames, 1))]
            times = [f / s.fps for f in range(len(frames))] if s.fps > 0 else [0.0] * len(frames)
            ex = sequence_extras(s)
            clips.append((s.label, times, frames, ex))
            table[s.label] = ex
            if s.activity:
                acts.setdefault(s.activity, []).append(s.label)
        w.animations(nodes, clips)
    extras = {'model': rel, 'sequences': table, 'activities': acts,
              'attachments': [{'name': a['name'], 'bone': model.bones[a['bone']]['name'],
                               'matrix': a['local'].round(5).tolist()} for a in model.main.attachments]}
    w.write(out_path, extras)
    return model, extras


def export_arms(game, glove_rel, sleeve_rel, out_path):
    """Glove + sleeve on the glove's skeleton in its idle pose (the arms models' only sequence)."""
    glove = srcanim.load(os.path.join(game, glove_rel), game)
    seq = glove.sequence('idle') or (glove.sequences[0] if glove.sequences else None)
    pose = glove.pose(seq, 0) if seq is not None else glove.bind()
    w = Writer(os.path.basename(out_path))
    nodes = w.skeleton(glove.bones, *pose)
    index = {b['name'].lower(): k for k, b in enumerate(glove.bones)}
    sources = [glove_rel] + ([sleeve_rel] if sleeve_rel else [])
    for rel in sources:
        mdl, parts = model_parts(game, os.path.join(game, rel))
        remap = [index.get(b['name'].lower(), -1) for b in mdl.bones]
        if min(remap) < 0:
            missing = [b['name'] for b, r in zip(mdl.bones, remap) if r < 0]
            raise ValueError('%s: bones not in the glove skeleton: %s' % (rel, missing))
        # joints of this part -> glove bone index; inverse binds of the part's own file
        ibm = [np.eye(4)[:3] for _ in glove.bones]
        for k, b in enumerate(mdl.bones):
            ibm[remap[k]] = b['poseToBone']
        for _, p in parts:
            p['joints'] = np.array(remap, np.uint8)[p['joints']]
        w.skinned_mesh(os.path.splitext(os.path.basename(rel))[0], parts, nodes, ibm)
    w.write(out_path, {'model': glove_rel, 'sleeve': sleeve_rel, 'pose': seq.label if seq else 'bind'})


def main(game=GAME, out=OUT):
    os.makedirs(out, exist_ok=True)
    report = {}
    for name, rel in VIEWMODELS.items():
        print(name)
        model, ex = export_animated(game, rel, os.path.join(out, name + '.glb'))
        report[name] = {'model': rel, 'sequences': list(ex['sequences']), 'activities': ex['activities']}
    for name, (glove, sleeve) in ARMS.items():
        print(name)
        export_arms(game, glove, sleeve, os.path.join(out, name + '.glb'))
        report[name] = {'glove': glove, 'sleeve': sleeve}
    for name, rel in WORLDMODELS.items():
        print(name)
        _, ex = export_animated(game, rel, os.path.join(out, name + '.glb'))
        report[name] = {'model': rel, 'sequences': list(ex['sequences'])}
    with open(os.path.join(out, 'items.json'), 'w') as f:
        json.dump(report, f, indent=1)
    for name in sorted(os.listdir(out)):
        if name.startswith(('v_', 'w_')):
            print('%-28s %6d KB' % (name, os.path.getsize(os.path.join(out, name)) // 1024))


if __name__ == '__main__':
    main(*sys.argv[1:])
