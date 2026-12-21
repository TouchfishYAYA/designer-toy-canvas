"""Version-bound local repair jobs and explicit candidate application."""
import json
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
import numpy as np

from core import config, exporters, mesh_ops
from core.pipeline_smart import make_client
from core.surface_repair import run_repair, save_json
from core.reference_reconstruction import plan_from_images
from .tripo_session import job_thread


class RepairRequest(BaseModel):
    round_name: str
    revision_name: str | None = None
    part_merges: list[dict] = []
    generate_reference: bool = False
    reference_run_id: str | None = None


class AdoptRequest(BaseModel):
    part_names: list[str]
    accept_unchecked: bool = False


class WorkflowSelectionRequest(BaseModel):
    part_names: list[str]


def selected_candidate(directory, run, names, *, validate=False, original_path=None):
    """Use confirmed geometry for every part the user did not select."""
    names = set(names)
    rows = {r['name']: r for r in run.get('report', {}).get('parts', [])}
    originals = mesh_ops.load_parts(original_path or directory/'confirmed.glb')
    candidates = {p.name: p for p in mesh_ops.load_parts(directory/'candidate.glb')}
    known = {p.name for p in originals}
    if not names or not names <= known or not names <= candidates.keys():
        raise HTTPException(422, '请选择有完整候选的部件')
    for name in names:
        if rows.get(name, {}).get('status') not in ('checked', 'needs_attention'):
            raise HTTPException(409, '所选部件没有完成修复检查')
        if validate:
            from core.repair_intersections import intersections
            from core.surface_repair import solid
            mesh = candidates[name].mesh
            if not np.isfinite(mesh.vertices).all() or not mesh.is_volume or any(intersections(mesh).values()):
                raise HTTPException(409, f'{name} 存在开口、无效几何或自交，不能采纳，请先修复网格')
            try: solid(mesh)
            except ValueError as exc: raise HTTPException(409, str(exc)) from exc
    result = [candidates[p.name] if p.name in names else p for p in originals]
    if len(result) != run['part_count']: raise HTTPException(409, '部件数量与确认记录不一致')
    for part in result:
        colors = part.mesh.visual.to_color().vertex_colors if part.mesh.visual.kind == 'texture' else part.mesh.visual.vertex_colors
        part.color = tuple(int(c) for c in colors[0][:3])
    return result


def binding(snap):
    target = next(r for r in snap['rounds'] if r['name'] == snap['active_round'])
    return {'round_name': snap['active_round'], 'revision_name': snap.get('active_revision'),
            'part_merges': target.get('part_merges', [])}


def register(app, ctx):
    def find(snap, run_id):
        run = next((r for r in snap.get('repair_runs', []) if r['id'] == run_id), None)
        if run is None: raise HTTPException(404, '修复任务不存在')
        return run

    def workflow_baseline(project, snap, run):
        """Use the input before the first workflow repair in this revision chain."""
        current = run
        seen = {run['id']}
        while current['binding']['revision_name']:
            parent = next((item for item in snap.get('repair_runs', [])
                           if item.get('workflow_revision') == current['binding']['revision_name']), None)
            if parent is None or parent['id'] in seen:
                break
            seen.add(parent['id'])
            current = parent
        return (project.workdir/'repairs'/current['id']/'confirmed.glb', current['binding'])

    def worker(project, run_id):
        run = find(project.snapshot(), run_id)
        directory = project.workdir/'repairs'/run_id
        try:
            def reference_image(image_path, prompt):
                client = make_client()
                try:
                    token = client.upload_file(image_path)
                    task_id = client.image_to_image(token, prompt)
                    task = client.wait(task_id, cancel_check=project.cancel_requested)
                    url = client.image_output_url(task)
                    if not url:
                        raise ValueError('Tripo 未返回补全参考图')
                    output = directory/'reference.generated.png'
                    client.download(url, output)
                    data = output.read_bytes()
                    output.unlink(missing_ok=True)
                    return data, {'task_id': task_id, 'credits': float(task.get('credits_consumed') or 0)}
                finally:
                    close = getattr(client, 'close', None)
                    if close:
                        close()

            report = run_repair(directory/'confirmed.glb', directory, ctx._progress(project),
                                project.cancel_requested, reference_image if run['generate_reference'] else None,
                                planner=plan_from_images, labels=run.get('part_labels', {}),
                                baseline=directory/'baseline.glb' if (directory/'baseline.glb').exists() else None)
            usage_path = directory/'reference_usage.json'
            credits = float(json.loads(usage_path.read_text()).get('credits') or 0) if usage_path.exists() else 0.0
            def finish(data):
                entry = find(data, run_id)
                if credits and not entry.get('reference_credit_charged'):
                    data['credits'] = float(data.get('credits') or 0) + credits
                    entry['reference_credit_charged'] = credits
                entry.update(status=report['status'], report=report)
                data.update(status='success', stage='repair_review', progress=100,
                            message='修复候选已保存，请查看检查结果', error=None)
            if not project.finish_task(finish):
                project.mutate(lambda data: find(data, run_id).update(status='cancelled'))
        except Exception as exc:
            detail = config.tripo_session().redact(str(exc))
            project.mutate(lambda data: find(data, run_id).update(status='failed', error=detail))
            ctx._fail(project, exc)

    @app.post('/api/projects/{project_id}/repairs', status_code=202)
    def start(project_id: str, req: RepairRequest):
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot()
            target = ctx._active_round(snap)
            if snap['status'] == 'running': raise HTTPException(409, '有任务正在运行')
            expected = {'round_name': req.round_name, 'revision_name': req.revision_name, 'part_merges': req.part_merges}
            if expected != binding(snap): raise HTTPException(409, '部件版本已变化，请重新打开确认窗口')
            reuse = None
            if req.reference_run_id:
                previous = find(snap, req.reference_run_id)
                if not req.generate_reference or previous['binding'] != expected:
                    raise HTTPException(409, '复用参考必须启用参考修形，且绑定同一部件版本')
                reuse = project.workdir/'repairs'/req.reference_run_id
                if not all((reuse/name).is_file() for name in ('reference.png', 'reference_input.png', 'geometry_plan.json')):
                    raise HTTPException(409, '该记录没有完整参考图和修形方案，无法免费复用')
            if req.generate_reference and not reuse and not (config.tripo_session().key or config.TRIPO_MOCK):
                raise HTTPException(409, '生成补全参考图需要在连接设置中验证 Tripo API Key')
            source = ctx._current_geometry(project, snap)
            parts = mesh_ops.load_parts(source)
            if req.part_merges:
                parts = mesh_ops.merge_parts(parts, req.part_merges, ctx._merged_group_colors(target))
            run_id = uuid.uuid4().hex
            directory = project.workdir/'repairs'/run_id
            directory.mkdir(parents=True)
            exporters.export_glb_combined(parts, directory/'confirmed.glb')
            original = project.workdir/'generated.glb'
            if original.is_file():
                shutil.copyfile(original, directory/'baseline.glb')
            labels = ctx._part_labels(target)
            for group in req.part_merges:
                labels[group['name']] = ' + '.join(labels.get(n, n) for n in group['part_names'])
            if reuse:
                if (reuse/'confirmed.glb').read_bytes() != (directory/'confirmed.glb').read_bytes() or previous.get('part_labels') != labels:
                    raise HTTPException(409, '原模型或标签已变化，不能复用旧参考')
                if (reuse/'baseline.glb').exists() != (directory/'baseline.glb').exists() or (
                    (reuse/'baseline.glb').exists() and (reuse/'baseline.glb').read_bytes() != (directory/'baseline.glb').read_bytes()):
                    raise HTTPException(409, 'P2 基准模型已变化，不能复用旧参考')
                for name in ('reference.png', 'reference_input.png', 'geometry_plan.json', 'reference_usage.json',
                             'reference_prompt.txt', 'reference_cameras.json'):
                    if (reuse/name).is_file(): shutil.copyfile(reuse/name, directory/name)
            run = {'id': run_id, 'binding': expected, 'status': 'running',
                   'generate_reference': req.generate_reference, 'part_labels': labels,
                   'reference_run_id': req.reference_run_id,
                   'part_count': len(parts)}
            save_json(directory/'confirmation.json', run)
            def reserve(data):
                data.setdefault('repair_runs', []).append(run)
                data.update(active_repair=run_id, status='running', stage='repair', progress=0,
                            message='已确认部件，准备保形修复', error=None, cancel_requested=False)
            project.mutate(reserve)
        job_thread(target=worker, args=(project, run_id)).start()
        return project.snapshot()

    @app.get('/api/projects/{project_id}/repairs/{run_id}/{artifact}')
    def artifact(project_id: str, run_id: str, artifact: str, part_names: str = '', workflow: bool = False):
        project = ctx._project(project_id)
        snap = project.snapshot()
        run = find(snap, run_id)
        baseline_path = workflow_baseline(project, snap, run)[0] if workflow else None
        if artifact == 'selection':
            if run['status'] not in ('checked', 'needs_attention'):
                raise HTTPException(409, '修复候选尚未完成')
            parts = selected_candidate(project.workdir/'repairs'/run_id, run, part_names.split(','), original_path=baseline_path)
            return Response(mesh_ops.combined_scene(parts).export(file_type='glb'), media_type='model/gltf-binary')
        if artifact == 'before' and baseline_path:
            return FileResponse(baseline_path)
        names = {'before': 'confirmed.glb', 'candidate': 'candidate.glb', 'reference': 'reference.png',
                 'reference-input': 'reference_input.png', 'report': 'report.json',
                 'plan': 'geometry_plan.json', 'measurements': 'measurements.json'}
        if artifact not in names: raise HTTPException(404, '未知修复文件')
        path = project.workdir/'repairs'/run_id/names[artifact]
        if not path.is_file(): raise HTTPException(404, '文件尚未生成')
        return FileResponse(path)

    @app.post('/api/projects/{project_id}/repairs/{run_id}/resume', status_code=202)
    def resume(project_id: str, run_id: str):
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot(); run = find(snap, run_id)
            if snap['status'] == 'running': raise HTTPException(409, '任务正在运行')
            if run['binding'] != binding(snap): raise HTTPException(409, '部件版本已变化，请新建修复')
            if run['status'] in ('checked', 'needs_attention'): raise HTTPException(409, '任务已完成，请查看检查结果')
            def reserve(data):
                find(data, run_id).update(status='running', error=None)
                data.update(status='running', stage='repair', active_repair=run_id, error=None,
                            cancel_requested=False, progress=0, message='继续已保存的修复任务')
            project.mutate(reserve)
        job_thread(target=worker, args=(project, run_id)).start()
        return project.snapshot()

    @app.post('/api/projects/{project_id}/repairs/{run_id}/apply')
    def apply(project_id: str, run_id: str):
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot(); run = find(snap, run_id)
            if snap['status'] == 'running': raise HTTPException(409, '有任务正在运行')
            if run['status'] != 'checked' or run['binding'] != binding(snap):
                raise HTTPException(409, '检查未通过或部件已变化，不能应用此候选')
            source = project.workdir/'repairs'/run_id/'candidate.glb'
            parts = mesh_ops.load_parts(source)
            if len(parts) != run['part_count']: raise HTTPException(409, '候选部件不完整')
            shutil.copyfile(source, project.workdir/'viewer.glb')
            previous = ctx._active_result(snap)
            revision = {'name': f'repair_{run_id}', 'task_id': '', 'part_names': [p.name for p in parts],
                        'completion_mode': 'surface_repair', 'palette_seed': 0,
                        'completed_glb': str(source), 'assembled_glb': str(source), 'rendered_image': None,
                        'parts': run['report']['candidate_parts'], 'credits': 0, 'local_assembly': True,
                        'dovetail_cuts': previous.get('dovetail_cuts', []),
                        'dovetail_sources': previous.get('dovetail_sources', {})}
            manifest_path = project.workdir/'manifest.json'
            manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
            entry = next(r for r in manifest['segment_rounds'] if r['name'] == snap['active_round'])
            entry.setdefault('revisions', []).append(revision)
            entry['part_merges'] = []
            manifest.update(viewer_glb=str(source), parts=revision['parts'])
            save_json(manifest_path, manifest)
            def save(data):
                target = ctx._active_round(data)
                target.setdefault('revisions', []).append(revision)
                target['part_merges'] = []
                find(data, run_id)['applied_revision'] = revision['name']
                data.update(active_revision=revision['name'], status='success', stage='completed',
                            message='已应用保形修复候选', progress=100)
            return project.mutate(save)

    @app.post('/api/projects/{project_id}/repairs/{run_id}/adopt')
    def adopt(project_id: str, run_id: str, req: AdoptRequest):
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot(); run = find(snap, run_id)
            if snap['status'] == 'running' or run['binding'] != binding(snap):
                raise HTTPException(409, '部件版本已变化或任务正在运行，请重新查看候选')
            if not req.accept_unchecked:
                raise HTTPException(422, '请先确认外形变化及未通过的装配检查')
            if run['status'] not in ('checked', 'needs_attention'):
                raise HTTPException(409, '修复任务未完成，不能采纳')
            directory = project.workdir/'repairs'/run_id
            parts = selected_candidate(directory, run, req.part_names, validate=True)
            name = f'repair_{run_id}_review_{uuid.uuid4().hex[:8]}'
            folder = directory/name
            folder.mkdir()
            shutil.copyfile(ctx._current_geometry(project, snap), folder/'previous.glb')
            source = folder/'selected.glb'
            exporters.export_glb_combined(parts, source)
            previous = ctx._active_result(snap)
            selected = sorted(set(req.part_names))
            review = {'part_names': selected, 'accepted_at': datetime.now(timezone.utc).isoformat(),
                      'status': 'manually_accepted', 'assembly_status': 'unchecked',
                      'source_report_status': run['report']['status']}
            revision = {'name': name, 'task_id': '', 'part_names': [p.name for p in parts],
                        'completion_mode': 'surface_repair', 'palette_seed': None,
                        'completed_glb': str(source), 'assembled_glb': str(source), 'rendered_image': None,
                        'parts': [p.info() for p in parts], 'credits': 0, 'local_assembly': True,
                        'repair_review': review, 'repair_source_run': run_id,
                        'dovetail_cuts': [c for c in previous.get('dovetail_cuts', []) if not {c['a'], c['b']}.intersection(selected)],
                        'dovetail_sources': {k:v for k,v in previous.get('dovetail_sources', {}).items() if k not in selected}}
            manifest_path = project.workdir/'manifest.json'
            manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
            entry = next(r for r in manifest['segment_rounds'] if r['name'] == snap['active_round'])
            entry.setdefault('revisions', []).append(revision); entry['part_merges'] = []
            manifest.update(viewer_glb=str(source), parts=revision['parts'])
            save_json(manifest_path, manifest)
            shutil.copyfile(source, project.workdir/'viewer.glb')
            def save(data):
                target = ctx._active_round(data)
                target.setdefault('revisions', []).append(revision); target['part_merges'] = []
                find(data, run_id).update(applied_revision=name, manual_review=review,
                    restore_file=str(folder/'previous.glb'))
                data.update(active_revision=name, active_repair=run_id, status='success', stage='repair_review',
                    progress=100, message='已按人工确认采纳所选部件；装配与打印检查仍未通过')
            return project.mutate(save)

    @app.post('/api/projects/{project_id}/repairs/{run_id}/workflow-selection')
    def workflow_selection(project_id: str, run_id: str, req: WorkflowSelectionRequest):
        """Update the workflow branch from its checked candidate selection."""
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot()
            run = find(snap, run_id)
            original = run['binding']
            workflow_revision = run.get('workflow_revision') or f'repair_{run_id}_workflow'
            current = binding(snap)
            original_active = current == original
            workflow_active = (current['round_name'] == original['round_name'] and
                               current['revision_name'] == workflow_revision and not current['part_merges'] and
                               run.get('workflow_revision') == workflow_revision)
            round_data = next((item for item in snap['rounds'] if item['name'] == original['round_name']), None)
            parent_exists = original['revision_name'] is None or any(
                item['name'] == original['revision_name'] for item in (round_data or {}).get('revisions', []))
            branch_switchable = (current['round_name'] == original['round_name'] and
                                 not current['part_merges'] and parent_exists)
            if snap['status'] == 'running' or not (original_active or workflow_active or branch_switchable):
                raise HTTPException(409, '部件版本已变化或任务正在运行，请重新打开修复节点')
            if run['status'] not in ('checked', 'needs_attention') or not run.get('report', {}).get('candidate'):
                raise HTTPException(409, '修复候选尚未完成')
            selected = sorted(set(req.part_names))
            if len(selected) > run['part_count']:
                raise HTTPException(422, '候选部件数量无效')
            directory = project.workdir/'repairs'/run_id
            manifest_path = project.workdir/'manifest.json'
            manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
            entry = next(r for r in manifest['segment_rounds'] if r['name'] == original['round_name'])
            viewer = project.workdir/'viewer.glb'
            baseline_path, baseline_binding = workflow_baseline(project, snap, run)
            original_viewer = directory/'workflow-original.glb'
            original_snap = {**snap, 'active_revision': baseline_binding['revision_name']}
            previous = ctx._active_result(original_snap)

            if not selected:
                if not run.get('workflow_revision'):
                    return snap
                shutil.copyfile(baseline_path, viewer)
                entry['part_merges'] = baseline_binding['part_merges']
                manifest.update(viewer_glb=str(viewer), parts=previous.get('parts', []))
                save_json(manifest_path, manifest)
                def clear(data):
                    ctx._active_round(data)['part_merges'] = baseline_binding['part_merges']
                    item = find(data, run_id)
                    item.pop('applied_revision', None)
                    item.pop('manual_review', None)
                    data.update(active_revision=baseline_binding['revision_name'], active_repair=run_id,
                                status='success', stage='repair_review', progress=100,
                                message='未选择修复候选，保留原模型')
                return project.mutate(clear)

            parts = selected_candidate(directory, run, selected, original_path=baseline_path)
            shutil.copyfile(baseline_path, original_viewer)
            source = directory/'workflow-selected.glb'
            exporters.export_glb_combined(parts, source)
            shutil.copyfile(source, viewer)
            review = {'part_names': selected, 'accepted_at': datetime.now(timezone.utc).isoformat(),
                      'status': 'selected_in_workflow', 'assembly_status': 'unchecked',
                      'source_report_status': run['report']['status']}
            revision = {'name': workflow_revision, 'task_id': '',
                        'part_names': [part.name for part in parts],
                        'completion_mode': 'surface_repair', 'palette_seed': None,
                        'completed_glb': str(source), 'assembled_glb': str(source),
                        'rendered_image': None, 'parts': [part.info() for part in parts],
                        'credits': 0, 'local_assembly': True,
                        'repair_review': review, 'repair_source_run': run_id,
                        'dovetail_cuts': [cut for cut in previous.get('dovetail_cuts', [])
                                          if not {cut['a'], cut['b']}.intersection(selected)],
                        'dovetail_sources': {key: value for key, value in previous.get('dovetail_sources', {}).items()
                                             if key not in selected}}
            revisions = entry.setdefault('revisions', [])
            old = next((i for i, item in enumerate(revisions) if item['name'] == workflow_revision), None)
            if old is None:
                revisions.append(revision)
            else:
                revisions[old] = revision
            entry['part_merges'] = []
            manifest.update(viewer_glb=str(viewer), parts=revision['parts'])
            save_json(manifest_path, manifest)
            def save(data):
                target = ctx._active_round(data)
                revisions = target.setdefault('revisions', [])
                old = next((i for i, item in enumerate(revisions) if item['name'] == workflow_revision), None)
                if old is None:
                    revisions.append(revision)
                else:
                    revisions[old] = revision
                target['part_merges'] = []
                find(data, run_id).update(workflow_revision=workflow_revision,
                                          applied_revision=workflow_revision, manual_review=review)
                data.update(active_revision=workflow_revision, active_repair=run_id,
                            status='success', stage='repair_review', progress=100,
                            message=f'已将 {len(selected)} 个修复候选送往下游节点')
            return project.mutate(save)

    @app.post('/api/projects/{project_id}/repairs/{run_id}/restore')
    def restore(project_id: str, run_id: str):
        project = ctx._project(project_id)
        with project._lock:
            snap = project.snapshot(); run = find(snap, run_id)
            if (snap['status'] == 'running' or not run.get('manual_review') or
                snap.get('active_revision') != run.get('applied_revision') or
                snap['active_round'] != run['binding']['round_name'] or binding(snap)['part_merges']):
                raise HTTPException(409, '当前版本已被继续编辑，不能直接撤回此次采纳')
            source = Path(run['restore_file'])
            if not source.is_file(): raise HTTPException(409, '修复前模型文件缺失')
            if (project.workdir/'viewer.glb').read_bytes() != (source.parent/'selected.glb').read_bytes():
                raise HTTPException(409, '当前模型已被继续编辑，不能直接撤回此次采纳')
            previous_snap = {**snap, 'active_revision': run['binding']['revision_name']}
            previous = ctx._active_result(previous_snap)
            manifest_path = project.workdir/'manifest.json'
            manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
            entry = next(r for r in manifest['segment_rounds'] if r['name'] == snap['active_round'])
            entry['part_merges'] = run['binding']['part_merges']
            shutil.copyfile(source, project.workdir/'viewer.glb')
            manifest.update(viewer_glb=str(project.workdir/'viewer.glb'), parts=previous.get('parts', []))
            save_json(manifest_path, manifest)
            def save(data):
                ctx._active_round(data)['part_merges'] = run['binding']['part_merges']
                item = find(data, run_id); item.pop('applied_revision', None); item.pop('manual_review', None)
                data.update(active_revision=run['binding']['revision_name'], status='success', stage='repair_review',
                    progress=100, message='已撤回人工采纳，恢复修复前版本')
            return project.mutate(save)
