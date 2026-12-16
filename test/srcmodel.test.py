"""python test/srcmodel.test.py  (needs the unpacked assets in maps_src/cs/assets; skips without)"""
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

ASSETS = os.path.join(ROOT, 'maps_src', 'cs', 'assets')
# one file of each kind: v44, v48, v49, foliage, two body parts, several meshes, odd normals, skinned
SAMPLES = [
    'models/props_urban/patio_table2.mdl',
    'models/concept/modern_chair.mdl',
    'models/props/cs_office/sofa.mdl',
    'models/props_foliage/aztec_jungleplants_01.mdl',
    'models/props_doors/doormainmetalsmall01.mdl',
    'models/props_interiors/chairlobby01.mdl',
    'items/zeus/models/weapons/v_eq_taser.mdl',
    'items/knife_t/models/weapons/v_knife_default_t.mdl',
    'items/player/hider/models/player/tm_phoenix.mdl',
    'items/player/seeker/models/player/ctm_gign.mdl',
]


def winding(p, n, t):
    face = np.cross(p[t[:, 1]] - p[t[:, 0]], p[t[:, 2]] - p[t[:, 0]])
    return ((face * n[t].sum(1)).sum(1) > 0).mean()


@unittest.skipUnless(os.path.isdir(ASSETS), 'assets not unpacked')
class SrcModelTest(unittest.TestCase):
    def test_samples(self):
        for name in SAMPLES:
            with self.subTest(name):
                parts = srcmodel.load(os.path.join(ASSETS, name))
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
        path = os.path.join(ASSETS, 'models/props/cs_office/sofa.mdl')
        mdl = srcmodel.MDL(path)
        for _, p, *_ in srcmodel.load(path):
            self.assertTrue((p.min(0) >= mdl.hull_min - 1).all() and (p.max(0) <= mdl.hull_max + 1).all())

    def test_skinned(self):
        mdl, meshes = srcmodel.load_skinned(os.path.join(ASSETS, SAMPLES[-1]))
        self.assertEqual(len(mdl.bones), 71)
        for m in meshes:
            self.assertLess(m['joints'].max(), len(mdl.bones))
            np.testing.assert_allclose(m['weights'].sum(1), 1, atol=1e-5)

    def test_every_model(self):
        for path in glob.glob(os.path.join(ASSETS, '**', '*.mdl'), recursive=True):
            if path.endswith('_animations.mdl'):
                continue                                  # no geometry
            with self.subTest(os.path.relpath(path, ASSETS)):
                self.assertTrue(srcmodel.load(path))


def glb_json(path):
    with open(path, 'rb') as f:
        data = f.read()
    return json.loads(data[20:20 + struct.unpack_from('<I', data, 12)[0]])


@unittest.skipUnless(os.path.isdir(ASSETS), 'assets not unpacked')
class ExportTest(unittest.TestCase):
    def test_animation_decoding(self):
        items = os.path.join(ASSETS, 'items')
        # frame animations from a .ani, run length ones inside the model, zero frames without the .ani
        taser = export_models.Anims(os.path.join(items, 'zeus', 'models', 'weapons', 'v_eq_taser.mdl'))
        player = export_models.Anims(os.path.join(items, 'player', 'seeker', 'models', 'player', 'ctm_gign.mdl'))
        library = export_models.Anims(os.path.join(items, 'player', 'seeker', 'models', 'player', 'ct_animations.mdl'))
        poses = [taser.pose(taser.index('draw'), 10), player.pose(player.index('testWalkN'), 7)]
        walk = library.zero_frames(library.index('walk_lower'))
        self.assertEqual([f for f, _ in walk], [0, 9, 18])
        self.assertIsNone(library.pose(library.index('walk_lower'), 0))
        for pos, quat, moved in poses + [p for _, p in walk]:
            self.assertTrue(moved.any())
            self.assertTrue(np.isfinite(pos).all() and np.abs(pos).max() < 100)
            np.testing.assert_allclose(np.linalg.norm(quat, axis=1), 1, atol=0.01)

    def test_export(self):
        with tempfile.TemporaryDirectory() as out, contextlib.redirect_stdout(io.StringIO()):
            export_models.main(ASSETS, out)
            clips = {name[:-4]: glb_json(os.path.join(out, name)) for name in os.listdir(out)}
        self.assertEqual(set(clips), {'knife_ct', 'knife_t', 'taser', 'healthshot', 'bumpmine', 'hider', 'seeker'})
        names = {k: {a['name'] for a in j.get('animations', [])} for k, j in clips.items()}
        self.assertEqual(names['taser'], {'idle', 'shoot1', 'draw'})
        self.assertEqual(names['healthshot'], {'idle', 'inject', 'draw'})
        for role in ('hider', 'seeker'):
            self.assertEqual(names[role], {'idle', 'walk', 'run', 'crouch_idle', 'crouch_walk', 'jump'})
        for name, j in clips.items():
            for primitive in j['meshes'][0]['primitives']:
                for key in ('JOINTS_0', 'WEIGHTS_0'):
                    self.assertEqual(j['accessors'][primitive['attributes'][key]]['type'], 'VEC4', name)


if __name__ == '__main__':
    unittest.main()
