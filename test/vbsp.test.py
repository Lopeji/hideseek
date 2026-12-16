"""tools/vbsp.py: the pure parts, then the converted seek_house if it has been built.  python test/vbsp.test.py"""
import io
import json
import os
import struct
import sys
import unittest

import numpy as np
from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, os.path.join(ROOT, 'tools'))
import vbsp                                                                  # noqa: E402

WEB = os.path.join(ROOT, 'web')
GLB_PATH = os.path.join(WEB, 'maps', 'seek_house.glb')


class Pure(unittest.TestCase):
    def test_patched_material_names(self):
        self.assertEqual(vbsp.clean_material('maps/seek_house_2016/GLASS/Pane_-12_3_40'), 'glass/pane')
        self.assertEqual(vbsp.clean_material('maps/x/nature/blend_grass_wvt_patch'), 'nature/blend_grass')
        self.assertEqual(vbsp.clean_material('CONCRETE\\HR_C\\HR_CONC_F'), 'concrete/hr_c/hr_conc_f')

    def test_vmt(self):
        vmt = vbsp.parse_vmt('"Lightmapped" {\n "$basetexture" "a\\b" // "$translucent" 1\n $nocull 1\n}')
        self.assertEqual(vmt['basetexture'], 'a\\b')
        self.assertTrue(vbsp.truthy(vmt, 'nocull'))
        self.assertFalse(vbsp.truthy(vmt, 'translucent'))
        self.assertTrue(vbsp.truthy(vbsp.parse_vmt('LightmappedGeneric { $translucent 1 $decal 1 }'), 'decal'))

    def test_texture_coordinates_are_over_the_maps_texture_size(self):
        ring = np.array([[0, 0, 0], [256, 0, 0], [256, -128, 0]], float)
        uv = vbsp.face_uv(ring, [1, 0, 0, 0, 0, -1, 0, 0] + [0] * 10, (0, 0, 0, 0, 512, 256))
        np.testing.assert_allclose(uv, [[0, 0], [0.5, 0], [0.5, 0.5]])

    def test_angle_matrix_is_sources(self):
        np.testing.assert_allclose(vbsp.angle_matrix(0, 90, 0) @ [1, 0, 0], [0, 1, 0], atol=1e-9)
        np.testing.assert_allclose(vbsp.angle_matrix(90, 0, 0) @ [1, 0, 0], [0, 0, -1], atol=1e-9)
        np.testing.assert_allclose(vbsp.angle_matrix(0, 0, 90) @ [0, 1, 0], [0, 0, 1], atol=1e-9)
        np.testing.assert_allclose(vbsp.up([1, 2, 3]), [1, 3, -2])

    def test_dxt1(self):
        # one block: colour 0 red, colour 1 blue; first row index 0, the rest index 1
        block = struct.pack('<HHI', 0xF800, 0x001F, 0x55555500)
        head = bytearray(80)
        head[:4] = b'VTF\0'
        struct.pack_into('<HH', head, 16, 4, 4)
        struct.pack_into('<i', head, 52, 13)
        px = np.asarray(vbsp.decode_vtf(bytes(head) + block))
        self.assertEqual(px[0, 0].tolist(), [255, 0, 0, 255])
        self.assertEqual(px[3, 3].tolist(), [0, 0, 255, 255])

    def test_alpha_modes(self):
        def image(alpha):
            a = np.full((4, 4, 4), 255, np.uint8)
            a[..., 3] = alpha
            return Image.fromarray(a, 'RGBA')
        fence = np.array([[0, 255] * 2] * 4)
        self.assertEqual(vbsp.alpha_mode({'translucent': '1'}, image(fence)), 'MASK')
        self.assertEqual(vbsp.alpha_mode({'translucent': '1'}, image(np.full((4, 4), 90))), 'BLEND')
        self.assertEqual(vbsp.alpha_mode({}, image(fence)), 'OPAQUE')

    def test_convex_brush(self):
        brush = vbsp.convex_brush(vbsp.box_corners((0, 0, 0), (10, 20, 30)), vbsp.BOX_TRIS)
        self.assertEqual(len(brush['p']), 6)
        self.assertEqual((brush['a'], brush['b']), ([0, 0, 0], [10, 20, 30]))
        self.assertTrue(vbsp.overlaps(brush, (5, 5, 5), (6, 6, 6)))
        self.assertFalse(vbsp.overlaps(brush, (11, 5, 5), (12, 6, 6)))
        self.assertAlmostEqual(vbsp.ray_brushes([brush], np.array([5.0, 50, 5]), (0, -1, 0)), 30)


@unittest.skipUnless(os.path.exists(GLB_PATH), 'seek_house not converted')
class Converted(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(GLB_PATH, 'rb') as f:
            f.read(12)
            n = struct.unpack('<I4s', f.read(8))[0]
            cls.j = json.loads(f.read(n))
            f.read(8)
            cls.blob = f.read()
        with open(os.path.join(WEB, 'data', 'seek_house.json')) as f:
            cls.data = json.load(f)

    def values(self, i):
        a = self.j['accessors'][i]
        v = self.j['bufferViews'][a['bufferView']]
        kind = {5126: '<f4', 5125: '<u4', 5123: '<u2', 5121: 'u1'}[a['componentType']]
        width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[a['type']]
        self.assertEqual(v['byteLength'], a['count'] * width * np.dtype(kind).itemsize)
        return np.frombuffer(self.blob, kind, a['count'] * width, v['byteOffset']).reshape(a['count'], width)

    def test_geometry(self):
        for mesh in self.j['meshes']:
            for prim in mesh['primitives']:
                count = {len(self.values(i)) for i in prim['attributes'].values()}
                self.assertEqual(len(count), 1)
                self.assertLess(self.values(prim['indices']).max(), count.pop())
                extras = self.j['materials'][prim['material']]['extras']
                self.assertTrue(extras['source'])
                self.assertEqual(extras['lightmapped'], 'TEXCOORD_1' in prim['attributes'])

    def test_images_decode_and_stay_small(self):
        for image in self.j['images']:
            view = self.j['bufferViews'][image['bufferView']]
            im = Image.open(io.BytesIO(self.blob[view['byteOffset']:view['byteOffset'] + view['byteLength']]))
            im.load()
            self.assertLessEqual(max(im.size), 1024 if image['name'] == 'lightmap' else 512, image['name'])

    def test_every_door_has_its_node(self):
        doors = sorted(n['extras']['door'] for n in self.j['nodes'] if 'door' in n.get('extras', {}))
        self.assertEqual(doors, list(range(len(self.data['doors']))))
        self.assertEqual(sum(d['seekerGate'] for d in self.data['doors']), 1)
        hinged = self.data['doors'][-12:]                            # the map's prop_door_rotating
        for door in hinged:
            self.assertFalse(door['breakable'])
            np.testing.assert_allclose(sorted(door['size']), [3, 48, 104], atol=0.5)

    def test_sky(self):
        with Image.open(os.path.join(WEB, self.data['sky_image'])) as im:
            self.assertEqual(im.size[0], 2 * im.size[1])
        self.assertIn('sky', self.data)


if __name__ == '__main__':
    unittest.main(verbosity=1)
