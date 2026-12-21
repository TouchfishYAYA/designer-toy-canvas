import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import trimesh
from fastapi.testclient import TestClient

from core import exporters, mesh_ops
from core.surface_repair import reference_prompt, repair_part, run_repair


class RepairTests(unittest.TestCase):
    def test_reference_prompt_stays_within_tripo_limit(self):
        descriptors=[{'name':f'tripo_part_{i}', 'label':'cushion'*40,
                      'openings':[{'vertices':list(range(1000))}]*60} for i in range(8)]
        prompt=reference_prompt(descriptors)
        self.assertLessEqual(len(prompt),1800)
        self.assertLessEqual(len(prompt.encode('utf-8')),1800)
        self.assertIn('tripo_part_0',prompt)
        self.assertNotIn('vertices',prompt)

    def test_closed_surface_preserved(self):
        source=trimesh.creation.box()
        result, report=repair_part(source)
        self.assertEqual(report['status'], 'checked')
        self.assertLess(report['surface_p95_ratio'], 1e-12)
        np.testing.assert_allclose(result.bounds, source.bounds)
        self.assertEqual(result.volume, source.volume)

    def test_large_opening_requires_shape_review(self):
        source=trimesh.creation.box()
        source.update_faces(np.arange(len(source.faces))>=2)
        result, report=repair_part(source)
        self.assertTrue(result.is_watertight)
        self.assertEqual(report['status'], 'needs_attention')
        self.assertTrue(any('结构性' in issue for issue in report['issues']))

    def test_fragments_not_silently_discarded(self):
        triangle=trimesh.Trimesh([[3,0,0],[3,1,0],[3,0,1]],[[0,1,2]],process=False)
        with self.assertRaisesRegex(ValueError,'独立碎片'):
            repair_part(trimesh.util.concatenate([trimesh.creation.box(),triangle]))

    def test_original_position_collisions_block_apply_status(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);source=root/'source.glb'
            a=trimesh.creation.box(); b=a.copy();b.apply_translation([.4,0,0])
            exporters.export_glb_combined([mesh_ops.Part('a',a),mesh_ops.Part('b',b)],source)
            report=run_repair(source,root/'result')
            self.assertEqual(report['status'],'needs_attention')
            self.assertEqual(len(report['collisions']),1)
            self.assertGreater(report['collisions'][0]['volume'],0)

    def test_separate_closed_parts_pass_and_resume(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);source=root/'source.glb'
            a=trimesh.creation.box();b=a.copy();b.apply_translation([2,0,0])
            exporters.export_glb_combined([mesh_ops.Part('a',a),mesh_ops.Part('b',b)],source)
            original=source.read_bytes()
            report=run_repair(source,root/'result')
            self.assertEqual(report['status'],'checked')
            self.assertEqual(report['path_status'],'sampled_pass')
            self.assertEqual(source.read_bytes(),original)
            with patch('core.surface_repair.repair_part',side_effect=AssertionError('checkpoint not reused')):
                self.assertEqual(run_repair(source,root/'result')['status'],'checked')

    def test_api_confirm_apply_and_stale_binding(self):
        from backend.smart_app import main
        from backend.smart_app.jobstore import Project
        from core.surface_repair import save_json
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);source=root/'source.glb'
            exporters.export_glb_combined([mesh_ops.Part('a',trimesh.creation.box())],source)
            round_data={'name':'round_001','viewer_glb':str(source),'segment_glb':str(source),
                        'parts':[{'name':'a','color':None}],'revisions':[]}
            project=Project('test',root,{'id':'test','status':'success','rounds':[round_data],
                                        'active_round':'round_001','active_revision':None})
            save_json(root/'manifest.json',{'segment_rounds':[round_data]})
            with patch.object(main,'_project',return_value=project),patch('backend.smart_app.repair.job_thread',return_value=Mock()):
                client=TestClient(main.app)
                response=client.post('/api/projects/test/repairs',json={'round_name':'wrong'})
                self.assertEqual(response.status_code,409)
                response=client.post('/api/projects/test/repairs',json={'round_name':'round_001'})
                self.assertEqual(response.status_code,202,response.text)
                run=response.json()['repair_runs'][0]
                self.assertTrue((root/'repairs'/run['id']/'confirmed.glb').is_file())
                project.update(status='success')
                self.assertEqual(client.post(f"/api/projects/test/repairs/{run['id']}/apply").status_code,409)
                report=run_repair(root/'repairs'/run['id']/'confirmed.glb',root/'repairs'/run['id'])
                project.data['repair_runs'][0].update(status=report['status'],report=report)
                project.data['active_revision']='changed'
                self.assertEqual(client.post(f"/api/projects/test/repairs/{run['id']}/apply").status_code,409)
                project.data['active_revision']=None
                result=client.post(f"/api/projects/test/repairs/{run['id']}/apply")
                self.assertEqual(result.status_code,200,result.text)
                self.assertEqual(result.json()['active_revision'],'repair_'+run['id'])


if __name__=='__main__':unittest.main()
