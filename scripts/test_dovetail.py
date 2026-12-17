"""Offline revision/API checks for imported Dovetail operations."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import trimesh
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend.smart_app import main as api
from backend.smart_app.jobstore import Project
from core import exporters, mesh_ops


class DovetailTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        directory = self.root / 'segment_rounds' / 'round_001'
        directory.mkdir(parents=True)
        self.original = trimesh.creation.box([4, 4, 4])
        self.other = trimesh.creation.box([1, 1, 1]); self.other.apply_translation([9, 0, 0])
        parts = [mesh_ops.Part('body', self.original, (255, 0, 0)), mesh_ops.Part('other', self.other, (0, 255, 0))]
        source = directory / 'viewer.glb'
        exporters.export_glb_combined(parts, source)
        target = dict(name='round_001', round_dir=str(directory), viewer_glb=str(source), segment_glb=str(source),
                      parts=[p.info() for p in parts], revisions=[])
        self.snapshot = dict(id='test', name='test', status='success', active_round='round_001', active_revision=None, rounds=[target])
        (self.root / 'manifest.json').write_text(json.dumps(dict(segment_rounds=[target])), encoding='utf-8')
        self.project = Project('test', self.root, self.snapshot)
        self.client = TestClient(api.app)
        patcher = patch.object(api, '_project', return_value=self.project)
        patcher.start(); self.addCleanup(patcher.stop)
        self.meshes = []
        for name, x in [('body_A', -1), ('body_B', 1)]:
            mesh = trimesh.creation.box([2, 4, 4]); mesh.apply_translation([x, 0, 0])
            self.meshes.append(dict(name=name, source='body', positions=mesh.vertices.ravel().tolist(), indices=mesh.faces.ravel().tolist()))
        self.cut = dict(a='body_A', b='body_B', center=[0, 0, 0], radius=2, n=[1, 0, 0], u=[0, 1, 0], v=[0, 0, 1], keyed=False)
        self.payload = dict(round_name='round_001', revision_name=None, part_names=['body'], meshes=self.meshes, cuts=[self.cut])

    def test_save_reload_export_and_pair_metadata(self):
        response = self.client.post('/api/projects/test/dovetail', json=self.payload)
        self.assertEqual(response.status_code, 200, response.text)
        data = response.json(); rev = data['rounds'][0]['revisions'][-1]
        self.assertEqual(data['active_revision'], 'revision_001')
        self.assertEqual(rev['dovetail_cuts'], [self.cut])
        self.assertEqual(rev['dovetail_sources'], {'body_A': 'body', 'body_B': 'body'})
        parts = {p.name:p.mesh for p in mesh_ops.load_parts(rev['assembled_glb'])}
        np.testing.assert_array_equal(parts['other'].vertices, self.other.vertices)
        np.testing.assert_array_equal(parts['other'].faces, self.other.faces)
        self.assertEqual(sum(parts[n].volume for n in ('body_A', 'body_B')), self.original.volume)
        self.assertTrue(all(p.is_volume for p in parts.values()))
        self.assertEqual(self.client.get('/api/projects/test/model').status_code, 200)
        exported = self.client.post('/api/projects/test/export', json=dict(form='parts', format='glb'))
        self.assertEqual(exported.status_code, 200, exported.text[:200])
        saved = json.loads(self.project.path.read_text(encoding='utf-8'))
        self.assertEqual(saved['active_revision'], data['active_revision'])
        # Saving reopened paired parts retains their original Mask ancestry.
        new_payload = {**self.payload, 'revision_name': data['active_revision'], 'part_names': ['body_A', 'body_B'],
                       'meshes': [{**m, 'source':m['name']} for m in self.meshes], 'cuts':[{**self.cut, 'keyed':True}]}
        response = self.client.post('/api/projects/test/dovetail', json=new_payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rounds'][0]['revisions'][-1]['dovetail_sources']['body_A'], 'body')

    def test_stale_version_and_invalid_mesh_leave_project_unchanged(self):
        stale = self.client.post('/api/projects/test/dovetail', json={**self.payload, 'revision_name':'old'})
        self.assertEqual(stale.status_code, 409)
        self.meshes[0]['indices'] = self.meshes[0]['indices'][3:]
        bad = self.client.post('/api/projects/test/dovetail', json=self.payload)
        self.assertEqual(bad.status_code, 422)
        self.assertIsNone(self.project.snapshot()['active_revision'])
        self.assertFalse((self.root / 'viewer.glb').exists())


if __name__ == '__main__':
    unittest.main()
