"""python test/srcanim.test.py  (reads game/csgo and web/models; skips without them)

Checks the Source animation decoder against properties the real data must have, and the exported
viewmodels after Source-style bone merge.
"""
import os
import sys
import unittest

import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, os.path.join(ROOT, 'tools'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import srcanim  # noqa: E402

GAME = os.path.join(ROOT, 'game', 'csgo')
MODELS = os.path.join(ROOT, 'web', 'models')
VIEWMODELS = ['v_knife_default_ct', 'v_knife_default_t', 'v_eq_taser', 'v_healthshot', 'v_bumpmine']


def load(name):
    return srcanim.load(os.path.join(GAME, 'models', 'weapons', name + '.mdl'), GAME)


def angle(q0, q1):
    return np.degrees(2 * np.arccos(np.clip(np.abs((q0 * q1).sum(-1)), 0, 1)))


@unittest.skipUnless(os.path.isdir(GAME), 'game/csgo not there')
class DecoderTest(unittest.TestCase):
    def test_quaternion48s(self):
        # a = first stored component x (index bits 00), the dropped largest is w
        import struct
        raw = struct.pack('<3H', 16384 + 2317, 16384, 16384)          # x = 0.1, y = z = 0
        q = srcanim.quat48s(raw, 0)
        np.testing.assert_allclose(q, [0.1, 0, 0, np.sqrt(1 - 0.01)], atol=1e-4)
        raw = struct.pack('<3H', 0x8000 | 16384, 16384, 0x8000 | 16384)   # bits 10: first is z; w negative? no: x
        q = srcanim.quat48s(raw, 0)
        self.assertAlmostEqual(abs(q[1]), 1.0, places=4)                  # the dropped one is (2 + 3) % 4 = y

    def test_every_frame_decodes(self):
        for name in VIEWMODELS + ['v_models/arms/glove_hardknuckle/v_glove_hardknuckle_blue']:
            m = load(name)
            self.assertTrue(m.sequences, name)
            for s in m.sequences:
                with self.subTest(name + ':' + s.label):
                    for f in range(s.frames):
                        pos, quat = m.pose(s, f)
                        self.assertTrue(np.isfinite(pos).all() and np.abs(pos).max() < 200)
                        np.testing.assert_allclose(np.linalg.norm(quat, axis=1), 1, atol=2e-3)

    def test_motion_is_continuous(self):
        """Wrong compressed-quaternion layouts show as large jumps between frames. Allow the few real
        snaps (the knife flipped in the hand during the heavy stab)."""
        for name in VIEWMODELS:
            m = load(name)
            for s in m.sequences:
                q = np.array([m.pose(s, f)[1] for f in range(s.frames)])
                if len(q) < 2:
                    continue
                steps = angle(q[1:], q[:-1])
                with self.subTest(name + ':' + s.label):
                    self.assertLess((steps > 45).mean(), 0.01)
                    self.assertLess(np.median(steps), 3)

    def test_fractional_frames_interpolate(self):
        m = load('v_knife_default_ct')
        s = m.sequence('draw')
        p0, q0 = m.pose(s, 10)
        p1, q1 = m.pose(s, 11)
        ph, qh = m.pose(s, 10.5)
        np.testing.assert_allclose(ph, (p0 + p1) / 2, atol=1e-6)
        self.assertTrue((angle(qh, q0) <= angle(q0, q1) + 1e-3).all())

    def test_loops_close(self):
        for name, label in (('v_healthshot', 'idle'), ('v_bumpmine', 'idle')):
            m = load(name)
            s = m.sequence(label)
            self.assertTrue(s.looping)
            p0, q0 = m.pose(s, 0)
            p1, q1 = m.pose(s, s.frames - 1)
            self.assertLess(np.abs(p0 - p1).max(), 0.01)
            self.assertLess(angle(q0, q1).max(), 0.5)

    def test_knife_stays_in_hand(self):
        """The knife bone is a child of the root, not of the hand; the animation must still keep it in the
        grip: its transform relative to the right hand is fixed while idling."""
        for name in ('v_knife_default_ct', 'v_knife_default_t'):
            m = load(name)
            knife, hand = m.names.index('v_weapon.knife'), m.names.index('v_weapon.Bip01_R_Hand')
            for label in ('idle1', 'idle2', 'draw'):
                rel = []
                s = m.sequence(label)
                for f in range(0, s.frames, 3):
                    w = m.world(*m.pose(s, f))
                    rel.append(np.linalg.inv(w[hand]) @ w[knife])
                rel = np.array(rel)
                with self.subTest(name + ':' + label):
                    self.assertLess(np.abs(rel[:, :3, 3] - rel[0, :3, 3]).max(), 0.6)

    def test_includemodel_and_sequences(self):
        m = load('v_knife_default_ct')
        self.assertTrue(m.files[1].path.replace('\\', '/').endswith('v_ct_knife_anim.mdl'))
        acts = m.activities()
        for act in ('ACT_VM_DRAW', 'ACT_VM_IDLE', 'ACT_VM_MISSCENTER', 'ACT_VM_HITCENTER', 'ACT_VM_SWINGHIT',
                    'ACT_VM_MISSCENTER2', 'ACT_VM_HITCENTER2', 'ACT_VM_SWINGHARD'):
            self.assertIn(act, acts)
        idle = {s.label: s.actweight for s in m.by_activity('ACT_VM_IDLE')}
        self.assertEqual(idle, {'idle1': 3, 'idle2': 1})
        draw = m.sequence('draw')
        self.assertEqual((draw.frames, draw.fps), (31, 30.0))
        self.assertAlmostEqual(draw.duration, 1.0)
        self.assertEqual([(e.cycle, e.options) for e in draw.events], [(0.0, 'Weapon_Knife.Deploy')])
        self.assertTrue(m.sequence('light_miss1').flags & srcanim.STUDIO_SNAP)

    def test_events(self):
        inject = load('v_healthshot').sequence('inject')
        names = [(e.name, e.options) for e in inject.events]
        self.assertIn(('CL_EVENT_SOUND', 'Healthshot.Prepare'), names)
        self.assertIn(('AE_WPN_HEALTHSHOT_INJECT', ''), names)
        self.assertEqual(inject.fps, 40.0)

    def test_weighted_pick(self):
        m = load('v_knife_default_t')
        rng = np.random.RandomState(1)
        picks = [srcanim.pick_weighted(m.by_activity('ACT_VM_IDLE'), rng).label for _ in range(4000)]
        self.assertAlmostEqual(picks.count('idle1') / len(picks), 0.75, delta=0.03)


@unittest.skipUnless(os.path.exists(os.path.join(MODELS, 'v_knife_ct.glb')), 'run tools/export_models.py first')
class ExportedViewmodelTest(unittest.TestCase):
    def test_bonemerged_glove_holds_the_knife(self):
        from gltfeval import Gltf, bonemerge
        for team in ('ct', 't'):
            w, a = Gltf(os.path.join(MODELS, 'v_knife_%s.glb' % team)), Gltf(os.path.join(MODELS, 'v_arms_%s.glb' % team))
            for label in ('idle1', 'draw', 'light_miss1', 'heavy_backstab'):
                dur = w.anims[label]['extras']['duration']
                for t in np.linspace(0, dur, 7):
                    ww = w.world(w.local(w.sample(label, t)))
                    aw = bonemerge(w, ww, a)
                    glove = np.concatenate([p for name, _, p, _ in a.skinned(aw) if 'glove' in name])
                    knife = np.concatenate([p for _, _, p, _ in w.skinned(ww)])[::7]
                    gap = np.sqrt(((glove[::3, None, :] - knife[None]) ** 2).sum(-1).min())
                    with self.subTest('%s %s %.2f' % (team, label, t)):
                        self.assertLess(gap, 0.01)          # metres: the glove touches the knife (1 cm)

    def test_idle_in_view(self):
        """With the glTF frame used as camera space, the knife and right hand are in front of the eye, low
        and to the right, as in CS:GO."""
        from gltfeval import Gltf
        w = Gltf(os.path.join(MODELS, 'v_knife_ct.glb'))
        ww = w.world(w.local(w.sample('idle1', 0)))
        p = ww[w.node_index('v_weapon.Bip01_R_Hand')][:3, 3]
        self.assertLess(p[2], -0.2)      # in front (-z)
        self.assertGreater(p[0], 0.05)   # right
        self.assertLess(p[1], 0)         # below


if __name__ == '__main__':
    unittest.main()
