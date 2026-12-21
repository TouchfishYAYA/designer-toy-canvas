"""Manual acceptance is explicit, selective, reversible and never a check pass."""
import json
import copy
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import trimesh
from fastapi.testclient import TestClient
from backend.smart_app import main
from backend.smart_app.jobstore import Project
from core import exporters, mesh_ops
from core.surface_repair import save_json


class RepairAdoptionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.folder = self.root/'repairs'/'run'
        self.folder.mkdir(parents=True)
        self.originals = []
        candidates = []
        for i, name in enumerate(('head','hair','collar')):
            source = trimesh.creation.box()
            source.apply_translation([i*2,0,0])
            self.originals.append(mesh_ops.Part(name,source))
            changed = source.copy(); changed.apply_scale(1.1)
            candidates.append(mesh_ops.Part(name,changed))
        exporters.export_glb_combined(self.originals,self.root/'source.glb')
        exporters.export_glb_combined(self.originals,self.folder/'confirmed.glb')
        exporters.export_glb_combined(candidates,self.folder/'candidate.glb')
        self.original_bytes = (self.root/'source.glb').read_bytes()
        round_data={'name':'r','viewer_glb':str(self.root/'source.glb'),
                    'segment_glb':str(self.root/'source.glb'), 'parts':[p.info() for p in self.originals],
                    'revisions':[], 'part_merges':[]}
        run={'id':'run','status':'needs_attention','part_count':3,
             'binding':{'round_name':'r','revision_name':None,'part_merges':[]},
             'report':{'status':'needs_attention','candidate':True,'parts':[
                 {'name':p.name,'status':'needs_attention','paired_surface':p.name!='collar'} for p in candidates]}}
        self.project=Project('test',self.root,{'id':'test','status':'success','active_round':'r',
            'active_revision':None,'rounds':[round_data],'repair_runs':[run]})
        save_json(self.root/'manifest.json',{'segment_rounds':[round_data]})
        self.mock=patch.object(main,'_project',return_value=self.project)
        self.mock.start();self.addCleanup(self.mock.stop)
        self.client=TestClient(main.app)
        self.url='/api/projects/test/repairs/run'

    def adopt(self,names=('head','hair'),accept=True):
        return self.client.post(self.url+'/adopt',json={'part_names':list(names),'accept_unchecked':accept})

    def test_explicit_acceptance_and_valid_selection_required(self):
        self.assertEqual(self.adopt(accept=False).status_code,422)
        self.assertEqual(self.adopt(('unknown',)).status_code,422)
        self.assertEqual(self.adopt(()).status_code,422)
        self.assertIsNone(self.project.snapshot()['active_revision'])
        self.assertEqual(self.client.post(self.url+'/apply').status_code,409)

    def test_head_and_hair_can_be_previewed_and_adopted_independently(self):
        candidates={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'candidate.glb')}
        before={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'confirmed.glb')}
        for selected in ('head','hair'):
            with self.subTest(selected=selected):
                response=self.client.get(self.url+'/selection',params={'part_names':selected})
                self.assertEqual(response.status_code,200,response.text[:100] if response.status_code!=200 else '')
                preview=self.root/'preview.glb'
                preview.write_bytes(response.content)
                for part in mesh_ops.load_parts(preview):
                    expected=candidates[part.name] if part.name==selected else before[part.name]
                    np.testing.assert_array_equal(part.mesh.vertices,expected.vertices)
                    np.testing.assert_array_equal(part.mesh.faces,expected.faces)
                self.assertIsNone(self.project.snapshot()['active_revision'])
                response=self.adopt((selected,))
                self.assertEqual(response.status_code,200,response.text)
                self.assertEqual(response.json()['repair_runs'][0]['manual_review']['part_names'],[selected])
                for part in mesh_ops.load_parts(self.root/'viewer.glb'):
                    expected=candidates[part.name] if part.name==selected else before[part.name]
                    np.testing.assert_array_equal(part.mesh.vertices,expected.vertices)
                self.assertEqual(self.client.post(self.url+'/restore').status_code,200)

    def test_selective_acceptance_preserves_originals_and_can_restore(self):
        response=self.adopt()
        self.assertEqual(response.status_code,200,response.text)
        snap=response.json()
        self.assertEqual(snap['repair_runs'][0]['report']['status'],'needs_attention')
        self.assertEqual(snap['repair_runs'][0]['status'],'needs_attention')
        revision=snap['rounds'][0]['revisions'][-1]
        self.assertEqual(revision['repair_review']['assembly_status'],'unchecked')
        actual={p.name:p.mesh for p in mesh_ops.load_parts(self.root/'viewer.glb')}
        candidates={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'candidate.glb')}
        before={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'confirmed.glb')}
        for name in ('head','hair'):
            np.testing.assert_array_equal(actual[name].vertices,candidates[name].vertices)
        np.testing.assert_array_equal(actual['collar'].vertices,before['collar'].vertices)
        np.testing.assert_array_equal(actual['collar'].faces,before['collar'].faces)
        self.assertEqual(self.client.get('/api/projects/test/model').content,(self.root/'viewer.glb').read_bytes())
        self.assertEqual(self.adopt().status_code,409)
        response=self.client.post(self.url+'/restore')
        self.assertEqual(response.status_code,200,response.text)
        self.assertIsNone(response.json()['active_revision'])
        self.assertEqual((self.root/'viewer.glb').read_bytes(),self.original_bytes)
        self.assertEqual(self.client.post(self.url+'/restore').status_code,409)

    def test_invalid_mesh_cannot_be_accepted(self):
        parts=mesh_ops.load_parts(self.folder/'candidate.glb')
        head=next(p for p in parts if p.name=='head')
        head.mesh.update_faces(np.arange(len(head.mesh.faces))>=2)
        exporters.export_glb_combined(parts,self.folder/'candidate.glb')
        self.assertEqual(self.adopt().status_code,409)
        self.assertIsNone(self.project.snapshot()['active_revision'])

    def test_changed_binding_or_busy_project_rejected(self):
        self.project.data['active_revision']='newer'
        self.assertEqual(self.adopt().status_code,409)
        self.project.data['active_revision']=None
        self.project.data['status']='running'
        self.assertEqual(self.adopt().status_code,409)

    def test_preview_does_not_apply_and_restore_rejects_later_edits(self):
        response=self.client.get(self.url+'/selection?part_names=head,hair')
        self.assertEqual(response.status_code,200,response.text[:100])
        self.assertEqual(response.headers['content-type'],'model/gltf-binary')
        self.assertIsNone(self.project.snapshot()['active_revision'])
        self.assertEqual(self.adopt().status_code,200)
        (self.root/'viewer.glb').write_bytes(self.original_bytes)
        self.assertEqual(self.client.post(self.url+'/restore').status_code,409)

    def test_workflow_selection_updates_output_and_empty_selection_restores_input(self):
        response=self.client.post(self.url+'/workflow-selection',json={'part_names':['head']})
        self.assertEqual(response.status_code,200,response.text)
        snap=response.json();run=snap['repair_runs'][0]
        self.assertEqual(snap['active_revision'],run['workflow_revision'])
        self.assertEqual(run['manual_review']['part_names'],['head'])
        selected={p.name:p.mesh for p in mesh_ops.load_parts(self.root/'viewer.glb')}
        candidate={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'candidate.glb')}
        np.testing.assert_array_equal(selected['head'].vertices,candidate['head'].vertices)

        response=self.client.post(self.url+'/workflow-selection',json={'part_names':['hair']})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json()['repair_runs'][0]['manual_review']['part_names'],['hair'])

        response=self.client.post(self.url+'/workflow-selection',json={'part_names':[]})
        self.assertEqual(response.status_code,200,response.text)
        self.assertIsNone(response.json()['active_revision'])
        self.assertNotIn('applied_revision',response.json()['repair_runs'][0])
        self.assertEqual((self.root/'viewer.glb').read_bytes(),self.original_bytes)

    def test_workflow_selection_allows_invalid_candidate_mesh_with_report_warning(self):
        parts=mesh_ops.load_parts(self.folder/'candidate.glb')
        head=next(p for p in parts if p.name=='head')
        head.mesh.update_faces(np.arange(len(head.mesh.faces))>=2)
        exporters.export_glb_combined(parts,self.folder/'candidate.glb')
        self.project.data['repair_runs'][0]['report']['parts'][0]['after']={'watertight': False}
        self.project.data['repair_runs'][0]['report']['parts'][0]['issues']=['存在开口']
        response=self.client.post(self.url+'/workflow-selection',json={'part_names':['head']})
        self.assertEqual(response.status_code,200,response.text)
        snap=response.json()
        self.assertEqual(snap['active_revision'],snap['repair_runs'][0]['workflow_revision'])
        self.assertEqual(snap['repair_runs'][0]['report']['parts'][0]['issues'],['存在开口'])
        output=next(part for part in mesh_ops.load_parts(self.root/'viewer.glb') if part.name=='head')
        self.assertFalse(output.mesh.is_watertight)

    def test_workflow_can_switch_to_later_repair_after_parent_selection_cleared(self):
        first=self.client.post(self.url+'/workflow-selection',json={'part_names':['head']})
        self.assertEqual(first.status_code,200,first.text)
        parent=first.json()['active_revision']
        second_folder=self.root/'repairs'/'second'
        second_folder.mkdir()
        shutil.copyfile(self.root/'viewer.glb',second_folder/'confirmed.glb')
        shutil.copyfile(self.folder/'candidate.glb',second_folder/'candidate.glb')
        parent_bytes=(second_folder/'confirmed.glb').read_bytes()
        second=copy.deepcopy(first.json()['repair_runs'][0])
        second.update(id='second',binding={'round_name':'r','revision_name':parent,'part_merges':[]})
        second.pop('workflow_revision',None)
        second.pop('applied_revision',None)
        second.pop('manual_review',None)
        self.project.mutate(lambda data:data['repair_runs'].append(second))
        preview=self.client.get('/api/projects/test/repairs/second/before?workflow=true')
        self.assertEqual(preview.status_code,200,preview.text[:100] if preview.status_code!=200 else '')
        self.assertEqual(preview.content,(self.folder/'confirmed.glb').read_bytes())
        self.assertNotEqual(preview.content,parent_bytes)
        cleared=self.client.post(self.url+'/workflow-selection',json={'part_names':[]})
        self.assertEqual(cleared.status_code,200,cleared.text)
        self.assertIsNone(cleared.json()['active_revision'])

        selected=self.client.post('/api/projects/test/repairs/second/workflow-selection',json={'part_names':['hair']})
        self.assertEqual(selected.status_code,200,selected.text)
        self.assertEqual((second_folder/'workflow-original.glb').read_bytes(),(self.folder/'confirmed.glb').read_bytes())
        selected_parts={p.name:p.mesh for p in mesh_ops.load_parts(self.root/'viewer.glb')}
        original_parts={p.name:p.mesh for p in mesh_ops.load_parts(self.folder/'confirmed.glb')}
        np.testing.assert_array_equal(selected_parts['head'].vertices,original_parts['head'].vertices)
        restored=self.client.post('/api/projects/test/repairs/second/workflow-selection',json={'part_names':[]})
        self.assertEqual(restored.status_code,200,restored.text)
        self.assertIsNone(restored.json()['active_revision'])
        self.assertEqual((self.root/'viewer.glb').read_bytes(),(self.folder/'confirmed.glb').read_bytes())


if __name__=='__main__':unittest.main()
