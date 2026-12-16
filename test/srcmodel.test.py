"""python test/srcmodel.test.py  (reads game/csgo; skips without it)"""
import contextlib
import glob
import io
import json
import os
import struct
import sys
import tempfile
import unittest

import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, os.path.join(ROOT, 'tools'))
import export_models  # noqa: E402
import srcmodel  # noqa: E402

GAME = os.path.join(ROOT, 'game', 'csgo')
# one file of each kind: static props, foliage, two body parts, several meshes, skinned viewmodels, players
SAMPLES = [
    'models/props_urban/patio_table2.mdl',
    'models/props/cs_office/sofa.mdl',
    'models/props_foliage/aztec_jungleplants_01.mdl',
    'models/props_doors/doormainmetalsmall01.mdl',
    'models/props_interiors/chairlobby01.mdl',
    'models/weapons/v_eq_taser.mdl',
    'models/weapons/v_knife_default_t.mdl',
    'models/weapons/v_models/arms/glove_hardknuckle/v_glove_hardknuckle_blue.mdl',
    'models/player/custom_player/legacy/tm_phoenix.mdl',
    'models/player/custom_player/legacy/ctm_gign.mdl',
]


def winding(p, n, t):
    face = np.cross(p[t[:, 1]] - p[t[:, 0]], p[t[:, 2]] - p[t[:, 0]])
    return ((face * n[t].sum(1)).sum(1) > 0).mean()


@unittest.skipUnless(os.path.isdir(GAME), 'game/csgo not there')
class SrcModelTest(unittest.TestCase):
    def test_samples(self):
        for name in SAMPLES:
            with self.subTest(name):
                parts = srcmodel.load(os.path.join(GAME, name))
                self.assertTrue(parts)
                for material, p, n, uv, t in parts:
                    self.assertIsInstance(material, str)
                    self.assertTrue(material)
                    self.assertEqual((p.shape[1], n.shape, uv.shape, t.shape[1]), (3, p.shape, (len(p), 2), 3))
                    self.assertGreaterEqual(t.min(), 0)
                    self.assertLess(t.max(), len(p))
                    self.assertTrue(np.isfinite(p).all() and np.isfinite(uv).all())
                    np.testing.assert_allclose(np.linalg.norm(n, axis=1), 1, atol=0.02)
                    self.assertGreater(winding(p, n, t), 0.95)

    def test_static_prop_fits_its_hull(self):
        path = os.path.join(GAME, 'models/props/cs_office/sofa.mdl')
        mdl = srcmodel.MDL(path)
        for _, p, *_ in srcmodel.load(path):
            self.assertTrue((p.min(0) >= mdl.hull_min - 1).all() and (p.max(0) <= mdl.hull_max + 1).all())

    def test_skinned(self):
        mdl, meshes = srcmodel.load_skinned(os.path.join(GAME, SAMPLES[-1]))
        self.assertGreater(len(mdl.bones), 50)
        for m in meshes:
            self.assertLess(m['joints'].max(), len(mdl.bones))
            np.testing.assert_allclose(m['weights'].sum(1), 1, atol=1e-5)

    def test_every_model(self):
        for path in glob.glob(os.path.join(GAME, 'models', '**', '*.mdl'), recursive=True):
            mdl = srcmodel.MDL(path)
            if not any(m['numvertices'] for b in mdl.bodyparts for m in b['models']):
                continue                                  # animation-only files (animset_*, *_anim)
            with self.subTest(os.path.relpath(path, GAME)):
                self.assertTrue(srcmodel.load(path))


def glb_json(path):
    with open(path, 'rb') as f:
        data = f.read()
    return json.loads(data[20:20 + struct.unpack_from('<I', data, 12)[0]])


@unittest.skipUnless(os.path.isdir(GAME), 'game/csgo not there')
class ExportTest(unittest.TestCase):
    def test_export(self):
        with tempfile.TemporaryDirectory() as out, contextlib.redirect_stdout(io.StringIO()):
            export_models.main(GAME, out)
            files = {name[:-4]: glb_json(os.path.join(out, name)) for name in os.listdir(out) if name.endswith('.glb')}
        self.assertEqual(set(files), set(export_models.VIEWMODELS) | set(export_models.ARMS)
                         | set(export_models.WORLDMODELS))
        names = {k: {a['name'] for a in j.get('animations', [])} for k, j in files.items()}
        self.assertEqual(names['v_taser'], {'idle', 'shoot1', 'draw'})
        self.assertEqual(names['v_healthshot'], {'idle', 'inject', 'draw'})
        self.assertEqual(names['v_bumpmine'], {'idle', 'deploy', 'fire'})
        self.assertTrue({'draw', 'idle1', 'idle2', 'light_miss1', 'heavy_backstab', 'lookat01'} <= names['v_knife_ct'])
        acts = files['v_knife_t']['scenes'][0]['extras']['activities']
        self.assertEqual(sorted(acts['ACT_VM_IDLE']), ['idle1', 'idle2'])
        for name, j in files.items():
            for mesh in j['meshes']:
                for primitive in mesh['primitives']:
                    for key in ('JOINTS_0', 'WEIGHTS_0'):
                        self.assertEqual(j['accessors'][primitive['attributes'][key]]['type'], 'VEC4', name)
                    self.assertIn('baseColorTexture', j['materials'][primitive['material']]['pbrMetallicRoughness'],
                                  name)


if __name__ == '__main__':
    unittest.main()
