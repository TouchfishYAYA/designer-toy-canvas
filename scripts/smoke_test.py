r"""冒烟测试：无需 HTTP，以 mock 覆盖智能分割产品全链路。

覆盖：H/P 系列显式建模 → smartsegment(model) → 重新分割
→ 对话 Mask 本地替身 → ref_image 网格分割
→ quick_cap（随机顶点色 + seed 持久化）→ 同一部件重补两次
→ 本地导出断言。

用法（Windows）:
    python scripts/smoke_test.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from unittest.mock import patch

os.environ["TRIPO_MOCK"] = "1"
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core import config  # noqa: E402

config.TRIPO_MOCK = True  # config 可能在环境变量生效前已被导入

from core import exporters, mesh_ops  # noqa: E402
from core.mock import MockTripoClient  # noqa: E402
from core.pipeline_smart import (  # noqa: E402
    PipelineOptions,
    run_complete_all,
    run_mask_generate,
    run_mask_segment_round,
    run_recomplete_part,
    run_reference_mask_segment_round,
    run_smart_segment_round,
    run_smart_uv,
    run_texture,
)

EXPECTED_NAMES = {"body", "head", "left_arm", "right_arm", "left_leg", "right_leg"}


def main() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="smoke_"))
    fake_image = tmp / "input.png"
    fake_image.write_bytes(b"\x89PNG\r\n\x1a\n fake")  # mock 客户端不读内容

    events: list[tuple[str, int, str]] = []

    def progress(stage: str, pct: int, message: str) -> None:
        events.append((stage, pct, message))

    client = MockTripoClient()
    workdir = tmp / "job"

    # 0) 参考原图 + 用户上传分割图：直接建模后走 mesh/segment v2，不经过 smartsegment。
    uploaded_mask = tmp / "uploaded_mask.png"
    uploaded_mask.write_bytes(b"\x89PNG\r\n\x1a\n mask")
    guided = run_reference_mask_segment_round(
        tmp / "guided_job",
        fake_image,
        uploaded_mask,
        PipelineOptions(model_quality="low", face_limit=10000),
        progress=progress,
        client=client,
    )
    assert guided.round_name == "round_001"
    assert guided.seg_type == "mask"
    assert guided.granularity is None
    assert guided.mask_image and Path(guided.mask_image).read_bytes() == uploaded_mask.read_bytes()
    guided_manifest = json.loads(
        (tmp / "guided_job" / "manifest.json").read_text(encoding="utf-8")
    )
    assert guided_manifest["generation"]["model_quality"] == "low"
    assert guided_manifest["generation"]["face_limit"] == 10000

    # HTTP multipart 入口也必须正确接收 image + mask_image，并选择 reference_mask 模式。
    from fastapi.testclient import TestClient
    from backend.smart_app import jobstore as http_jobstore
    from backend.smart_app import main as smart_app

    http_jobstore.SMART_JOBS_DIR = tmp / "http_jobs"
    smart_app.PROJECTS = http_jobstore.ProjectStore()
    with TestClient(smart_app.app) as web:
        response = web.post(
            "/api/projects",
            files={
                "image": ("reference.png", fake_image.read_bytes(), "image/png"),
                "mask_image": ("parts.png", uploaded_mask.read_bytes(), "image/png"),
            },
            data={"quality": "low", "face_limit": "10000"},
        )
        assert response.status_code == 202, response.text
        project_id = response.json()["project_id"]
        deadline = time.monotonic() + 10
        while True:
            snap = web.get(f"/api/projects/{project_id}").json()
            if snap["status"] != "running":
                break
            assert time.monotonic() < deadline, "双图 HTTP 项目等待超时"
            time.sleep(0.05)
        assert snap["status"] == "success", snap.get("error")
        assert snap["input_mode"] == "reference_mask"
        assert snap["rounds"][0]["seg_type"] == "mask"

        agent_url = f"/api/projects/{project_id}/canvas-agent"
        canvas = {"parts": [{"name": "head", "label": "头部"}], "selection": ["head"]}
        for message, action in [
            ("展开到 60%", {"action": "explode", "percent": 60}),
            ("隔离当前部件", {"action": "isolate", "names": ["head"]}),
            ("补全模型", {"action": "complete"}),
        ]:
            response = web.post(agent_url, json={**canvas, "message": message})
            assert response.status_code == 200, response.text
            assert response.json() == action, response.text
        assert web.post(agent_url, json={**canvas, "message": " "}).status_code == 422
        with patch.object(config, "TRIPO_MOCK", False), patch.object(smart_app.canvas_agent.llm, "ready", return_value=True):
            planner = smart_app.canvas_agent.llm
            with patch.object(planner, "chat_completion", return_value='{"action":"isolate","names":["head"]}'):
                response = web.post(agent_url, json={**canvas, "message": "只让我看头部"})
                assert response.json() == {"action": "isolate", "names": ["head"]}, response.text
            with patch.object(planner, "chat_completion", return_value='{"action":"explode","percent":101}'):
                response = web.post(agent_url, json={**canvas, "message": "把模型展开"})
                assert response.status_code == 502, response.text
        assert web.get(f"/api/projects/{project_id}").json() == snap

        def settle(id: str) -> dict:
            deadline = time.monotonic() + 10
            while True:
                state = web.get(f"/api/projects/{id}").json()
                if state["status"] != "running":
                    assert state["status"] == "success", state.get("error")
                    return state
                assert time.monotonic() < deadline, "工作流节点等待超时"
                time.sleep(0.05)

        files = {
            "image": ("reference.png", fake_image.read_bytes(), "image/png"),
            "mask_image": ("parts.png", uploaded_mask.read_bytes(), "image/png"),
        }
        response = web.post("/api/projects", files=files, data={"generate_only": "true"})
        assert response.status_code == 202, response.text
        parent = settle(response.json()["project_id"])
        assert parent["stage"] == "generated" and parent["active_round"] is None
        assert web.get(f"/api/projects/{parent['id']}/model").status_code == 200
        branches = []
        for route in ("resegment", "segment-uploaded-mask"):
            response = web.post(f"/api/projects/{parent['id']}/fork")
            assert response.status_code == 201, response.text
            branch = response.json()
            assert branch["id"] != parent["id"]
            assert Path(branch["generation"]["generated_glb"]).parent.name == branch["id"]
            response = web.post(f"/api/projects/{branch['id']}/{route}", json={"granularity": "fine"})
            assert response.status_code == 202, response.text
            branches.append(settle(branch["id"]))
        assert [branch["rounds"][0]["seg_type"] for branch in branches] == ["model", "mask"]
        assert web.get(f"/api/projects/{parent['id']}").json() == parent
        branch_id = branches[0]["id"]
        assert web.post(f"/api/projects/{branch_id}/complete").status_code == 202
        assert settle(branch_id)["active_revision"] is not None
        assert web.get(f"/api/projects/{branches[1]['id']}").json()["active_revision"] is None

    # 1) 首轮先显式生成 H 系列高模，再以 seg_type=model 分割。
    round_a = run_smart_segment_round(
        workdir,
        PipelineOptions(granularity="medium", hint="robot with arms and legs"),
        progress=progress,
        image_path=fake_image,
        client=client,
    )
    assert round_a.round_name == "round_001"
    assert round_a.seg_type == "model"
    assert round_a.hint == "robot with arms and legs"
    assert round_a.prompt, "首轮应返回语义标签 prompt"
    assert round_a.mask_image and Path(round_a.mask_image).exists(), "mask 未下载"
    assert round_a.seg_task_id != round_a.task_id, "mock 应给出底层分割子任务 id"
    assert (workdir / "generated.glb").exists(), "首轮应下载基模"
    assert {part["name"] for part in round_a.parts} == EXPECTED_NAMES
    first_manifest = json.loads((workdir / "manifest.json").read_text(encoding="utf-8"))
    assert first_manifest["generation"]["face_limit"] == 100000
    segment_uv = run_smart_uv(workdir, progress=progress, client=client, bake=False)
    assert segment_uv["revision"] is None
    assert Path(segment_uv["smart_uv_glb"]).exists()
    assert Path(segment_uv["uv_render"]).exists()
    segment_texture = run_texture(
        workdir, progress=progress, client=client, pbr=True, texture_quality="detailed"
    )
    assert segment_texture["revision"] is None
    assert Path(segment_texture["textured_glb"]).exists()

    # 2) 重新分割 seg_type=model：换 hint/粒度，基模不重建。
    round_b = run_smart_segment_round(
        workdir,
        PipelineOptions(granularity="fine", hint="split the arms further"),
        progress=progress,
        client=client,
    )
    assert round_b.round_name == "round_002"
    assert round_b.seg_type == "model"
    assert round_b.task_id != round_a.task_id
    manifest = json.loads((workdir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["generation"]["base_file_token"], "重新分割应缓存基模 file_token"

    # 3) 模拟服务仅返回占位图，没有可匹配的 Mask 色区。
    assert all(part["color"] is None for part in round_a.parts)
    assert all(part["color"] is None for part in round_b.parts)
    segmented_parts = mesh_ops.load_parts(round_b.viewer_glb)
    offsets = mesh_ops.explode_offsets(segmented_parts, t=0.5)
    assert set(offsets) == EXPECTED_NAMES
    assert any(any(abs(v) > 1e-3 for v in offset) for offset in offsets.values())

    # 4) 对话调 Mask：本地替身覆盖候选图与 ref_image 分割轮次。
    mask_result = run_mask_generate(
        workdir,
        "separate head, torso, arms and legs",
        progress=progress,
        client=client,
    )
    assert Path(mask_result["candidate_path"]).exists(), "Mask 候选未下载"
    assert mask_result["chat"]["candidates"] == 1
    assert mask_result["chat"]["labels"], "对话未生成部件标签"
    mask_round = run_mask_segment_round(workdir, progress=progress, client=client)
    assert mask_round.round_name == "round_003"
    assert mask_round.seg_type == "mask"
    assert mask_round.granularity is None, "Mask 分割不应记录粒度"
    assert Path(mask_round.mask_image).exists(), "ref_image 未保存到分割轮次"
    assert {part["name"] for part in mask_round.parts} == EXPECTED_NAMES

    # 5) 智能补全（生成随机顶点色），再对同一部件连续重补两次。
    completed = run_complete_all(round_b, progress=progress, client=client)
    retry_1 = run_recomplete_part(round_b, ["head"], progress=progress, client=client)
    retry_2 = run_recomplete_part(round_b, ["head"], progress=progress, client=client)
    revision_uv = run_smart_uv(workdir, progress=progress, client=client, bake=True)
    assert revision_uv["revision"] == "revision_003"
    assert Path(revision_uv["smart_uv_glb"]).exists()
    revision_texture = run_texture(
        workdir, progress=progress, client=client, pbr=True, texture_quality="detailed"
    )
    assert completed.revision == "revision_001"
    assert retry_1.revision == "revision_002"
    assert retry_2.revision == "revision_003"
    assert completed.segment_round == retry_2.segment_round == "round_002"
    assert len(retry_2.parts) == 6
    assert Path(retry_2.viewer_glb).exists(), "viewer.glb 未生成"
    assert revision_texture["revision"] == "revision_003"
    assert Path(revision_texture["textured_glb"]).exists()

    manifest = json.loads((workdir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["active_round"] == "round_002"
    revisions = manifest["segment_rounds"][1]["revisions"]
    assert [revision["name"] for revision in revisions] == [
        "revision_001",
        "revision_002",
        "revision_003",
    ]
    assert [revision["part_names"] for revision in revisions] == [None, ["head"], ["head"]]

    # 6) 补全后的随机顶点色：seed 持久化、跨修订稳定、互不撞色、与调色板一致。
    seeds = {revision["palette_seed"] for revision in revisions}
    assert len(seeds) == 1, "重补修订应沿用同一 palette_seed"
    seed = seeds.pop()
    assert isinstance(seed, int)
    for revision in revisions:
        colors = [tuple(part["color"]) for part in revision["parts"]]
        assert all(color is not None for color in colors), "补全后应有顶点色"
        assert len(set(colors)) == 6, "随机顶点色撞色"
        assert colors == mesh_ops.random_palette(6, seed), "颜色与持久化 seed 不一致"
    base_colors = {part["name"]: tuple(part["color"]) for part in revisions[0]["parts"]}
    final_colors = {part["name"]: tuple(part["color"]) for part in revisions[-1]["parts"]}
    assert base_colors == final_colors, "重补后同名部件颜色发生跳变"

    # 7) viewer.glb 烘焙的顶点色与状态一致（视口即所得，导出同源）。
    final_parts = mesh_ops.load_parts(retry_2.viewer_glb)
    assert {part.name for part in final_parts} == EXPECTED_NAMES
    reloaded = {
        part.name: tuple(part.mesh.visual.vertex_colors[0][:3]) for part in final_parts
    }
    assert reloaded == final_colors, "viewer.glb 顶点色与项目状态不一致"

    assert any(event[0:2] == ("done", 100) for event in events), "补全进度未到 done/100"
    stages = [stage for stage, _, _ in events]
    for expected in ("upload", "segment", "complete", "colorize", "done"):
        assert expected in stages, f"缺少阶段 {expected}"

    # 8) 从最终 revision 导出全部本地形态，并验证文件内容（合拢几何，无分离位移）。
    out = tmp / "exports"
    out.mkdir()
    exporters.export_model(final_parts, "merged", "glb", out / "merged.glb")
    exporters.export_model(final_parts, "combined", "glb", out / "combined.glb")
    exporters.export_model(final_parts, "merged", "obj", out / "merged.obj")
    exporters.export_model(final_parts, "combined", "obj", out / "combined.obj")
    exporters.export_model(final_parts, "single", "glb", out / "head.glb", part_name="head")
    exporters.export_model(final_parts, "parts", "obj", out / "parts.zip")

    obj_text = (out / "combined.obj").read_text(encoding="utf-8")
    assert "o body" in obj_text, "OBJ 缺少部件分组"
    first_v = next(line for line in obj_text.splitlines() if line.startswith("v "))
    assert len(first_v.split()) == 7, f"OBJ 顶点行缺颜色扩展: {first_v}"
    with zipfile.ZipFile(out / "parts.zip") as archive:
        assert set(archive.namelist()) == {f"{name}.obj" for name in EXPECTED_NAMES}
    assert len(mesh_ops.load_parts(out / "combined.glb")) == 6
    assert len(mesh_ops.load_parts(out / "head.glb")) == 1
    exported = mesh_ops.load_parts(out / "combined.glb")
    center_a, _ = mesh_ops.scene_bounds(segmented_parts)
    center_b, _ = mesh_ops.scene_bounds(exported)
    assert all(abs(a - b) < 1e-3 for a, b in zip(center_a, center_b)), "导出模型疑似带分离位移"
    for artifact in out.iterdir():
        assert artifact.stat().st_size > 0, f"{artifact.name} 为空"

    # 9) 低模路径：首轮即先 P 系列显式建模，再对基模 seg_type=model 分割。
    low_events: list[tuple[str, int, str]] = []
    low_workdir = tmp / "job_low"
    round_low = run_smart_segment_round(
        low_workdir,
        PipelineOptions(granularity="medium", model_quality="low"),
        progress=lambda *a: low_events.append(a),
        image_path=fake_image,
        client=client,
    )
    assert round_low.seg_type == "model", "低模首轮应走 seg_type=model"
    assert (low_workdir / "generated.glb").exists(), "低模路径应先下载 P 系列基模"
    low_manifest = json.loads((low_workdir / "manifest.json").read_text(encoding="utf-8"))
    low_generation = low_manifest["generation"]
    assert low_generation["model_quality"] == "low"
    assert low_generation["gen_model"] == "P1-20260311"
    assert low_generation["base_file_token"], "低模基模 token 应已缓存供重分割复用"
    assert "generate" in {stage for stage, _, _ in low_events}, "低模路径缺少 generate 阶段"
    assert {part["name"] for part in round_low.parts} == EXPECTED_NAMES

    # 高模路径 manifest 也应记录质量来源
    assert manifest["generation"]["model_quality"] == "high"

    blender = exporters.find_blender()
    print(f"Blender: {blender or '未找到（FBX 导出将走 Tripo 兜底或报 422）'}")
    print(f"分割轮次: {round_a.round_name}(model), {round_b.round_name}(model)")
    print(f"语义标签: {round_a.prompt}")
    print(f"补全修订: {[revision['name'] for revision in revisions]}，palette_seed={seed}")
    print(f"导出产物: {sorted(artifact.name for artifact in out.iterdir())}")
    print(f"低模路径: {round_low.round_name}(seg_type={round_low.seg_type}, gen={low_generation['gen_model']})")
    print(f"OK - 智能分割/重分割/补全着色/seed 稳定/导出/高低模路径断言全部通过（{tmp}）")


if __name__ == "__main__":
    main()
