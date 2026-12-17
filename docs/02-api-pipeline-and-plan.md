# 真实 API 链路与实现计划

本文是项目当前唯一的链路基准。代码以 `core/tripo_client.py`、`core/llm.py`、`core/pipeline_smart.py` 和 `backend/smart_app/main.py` 为准。

## 1. 产品链路

```text
上传原图
  → OpenAI 识别部件并生成 Mask（同时上传分割图时直接使用上传 Mask）
  → H/P 系列根据原图生成 3D（可控面数）
  → mesh/segment(v2, input=建模任务 ID, ref_image=Mask 文件 token)
  → 可选：智能 UV（POST /mesh/uv 重展）
  → 可选：为当前分割结果生成贴图
  → 对话调整 Mask → mesh/segment(v2.0-20260430) 重分割
  → quick_cap 补全全部或指定部件
  → 若启用贴图：对补全后的新网格重新生成贴图
  → 本地顶点色 / 分离预览 / GLB、OBJ、FBX 导出
```

所有 Tripo 处理接口都是异步任务：创建任务得到 `task_id`，通过 `GET /v3/tasks/{task_id}` 轮询到 `success`，成功后立即下载临时 URL。

## 2. 外部 API

基础地址默认 `https://openapi.tripo3d.ai/v3`，失败时客户端在 `.ai` 与 `.com` 域名间回退。鉴权为 `Authorization: Bearer <TRIPO_API_KEY>`。

### 2.1 上传

`POST /v3/files`

- 输入：multipart `file`
- 输出：`file_token`
- 用途：上传原图、生成后的基模、Mask 参考图和分割模型

### 2.2 图生 3D

`POST /v3/generation/image-to-model`

高模：

```json
{
  "input": "file_token",
  "model": "v3.1-20260211",
  "face_limit": 100000,
  "texture": false,
  "pbr": false
}
```

- 面数范围：1,000–1,500,000
- 游戏资产建议：50,000–100,000
- Web/移动端建议：10,000–50,000

低模：

```json
{
  "input": "file_token",
  "model": "P1-20260311",
  "face_limit": 10000,
  "texture": false,
  "pbr": false
}
```

- 面数范围：50–20,000
- 默认：10,000

两条路径都先生成纯几何。即使用户在首屏勾选“生成贴图”，也在分割后调用贴图接口；这样贴图对应真正要使用的分割网格，避免对分割前基模重复计费。

### 2.3 智能分割

`POST /v3/mesh/smartsegment`

```json
{
  "seg_type": "model",
  "model": "uploaded_glb_token",
  "granularity": "medium",
  "hint": "optional instruction",
  "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
}
```

输出中使用：

- `seg_model_url`：分割 GLB
- `seg_task_id`：后续 `mesh/complete` 的输入
- `mask_url`：分割示意图
- `prompt`：语义标签

此 smartsegment 路径仅供旧脚本兼容。工作台首轮和「重新分割」均使用 OpenAI 从上传原图生成 Mask，再调用 `mesh/segment(ref_image)`；重新分割复用基模生成任务，不重新建模。

### 2.4 上传分割图 / 对话调整 Mask

对话生成 Mask 使用两段式正式链路：

1. `POST https://api.openai.com/v1/chat/completions`：OpenAI 视觉模型读取用户
   上传的原图、历史标签和累计用户指令，输出英文部件标签；
2. `POST https://api.openai.com/v1/images/edits`：把同一张上传原图、严格纯色
   Mask 提示词和标签交给 `OPENAI_IMAGE_MODEL`（默认 `gpt-image-2.5-sunburst`），
   使用 `size=auto`、`quality=high` 生成 PNG，并要求保持原图比例、构图和视角；
3. 解码并验证 Mask 候选，标签、消息、来源、模型和图片 usage 写入 `manifest.json`；
4. 用户继续对话时重新整理累计要求并生成下一版候选。

生成 Mask 始终使用上传原图，不使用 Tripo 建模渲染图；缺少原图时明确报错。
OpenAI 单独计费，不增加 Tripo 积分。图片生成失败可从对话入口重试。
接口参考：[OpenAI 图片生成与编辑文档](https://developers.openai.com/api/docs/guides/image-generation)。

Mask 有三个来源：「开始创造」自动生成、首屏直接上传分割图，或通过对话生成候选。采用时都调用：

`POST /v3/mesh/segment`

```json
{
  "input": "original_generation_task_id",
  "model": "v2.0-20260430",
  "ref_image": "mask_file_token",
  "split_by_connectivity": false
}
```

必须使用 `v2.0-20260430`。`input` 优先使用原始建模任务 ID，以保持参考图与模型朝向一致。提供 `ref_image` 后，产品界面不再展示粒度和连通域参数；客户端同时显式关闭按连通性继续拆碎，兼容服务端曾出现的二次碎片化行为。

首屏「开始创造」的完整链路：

```text
原图 + 拆分描述/粒度 → OpenAI 标签 → OpenAI Images Edits → Mask PNG
原图 → Tripo image-to-model → generation task_id
Mask PNG → Tripo files → mask file_token
generation task_id + mask file_token → mesh/segment(v2) → 分割 GLB
```

首轮不调用 `smartsegment`。OpenAI Mask 失败时停止，不启动 Tripo 建模。

首屏上传两张图时的完整链路：

```text
参考原图 → files → image-to-model → generation task_id
分割图   → files → mask file_token
generation task_id + mask file_token → mesh/segment(v2) → 分割 GLB
```

### 2.5 部件补全

`POST /v3/mesh/complete`

```json
{
  "input": "seg_task_id",
  "completion_mode": "quick_cap"
}
```

重补单件时增加：

```json
{"part_names": ["part_name"]}
```

补全会改变几何、切口和可能的 UV，因此旧贴图不视为有效。项目启用自动贴图时，补全成功后必须再次调用 `models/texture`。

### 2.6 智能 UV

`POST /v3/mesh/uv`

```json
{
  "input": "uploaded_glb_file_token",
  "model": "default",
  "bake": false
}
```

对照 `E:\uv_test` / GameBench 已跑通的路径：

- 输入：当前分割或补全 GLB 的 `file_token`（不跨 host 引用正式环境 task_id）；
- 输出：`model_url` 重展后的模型，可选 `uv_render_url` 布局预览；
- `bake=false`：分割后尚未贴图时只重展 UV；
- `bake=true`：已有贴图时把原贴图烘焙到新布局。

该接口目前主要在国际测试服 `https://openapi-staging.tripo3d.ai/v3` 开放。配置 `TRIPO_INTL_STAGING_API_KEY` 后，工作台只把当前网格上传到测试服做 UV，生成 / 分割 / 贴图仍走正式环境。

### 2.7 生成贴图

`POST /v3/models/texture`

```json
{
  "input": "completed_task_id_or_uploaded_segment_glb",
  "texture_prompt": "original_image_file_token",
  "pbr": true,
  "texture_quality": "detailed"
}
```

- 已做过智能 UV：上传 `smart_uv.glb`，贴到新布局；
- 分割后未补全：上传 `segment.glb`，以文件 token 作为输入；
- 补全后：使用当前 `mesh_complete` 任务 ID；
- `standard` 更快，`detailed` 质量更高；
- PBR 开启时生成基础色、金属度、粗糙度和法线等材质信息。

### 2.8 格式转换

`POST /v3/models/convert`

本地导出优先由 `core/exporters.py` 完成。FBX 优先使用本机 Blender 无界面转换；不可用时才使用 Tripo 转换接口。GLB 最完整地保留层级、贴图和顶点色。

## 3. 本地后端 API

- `POST /api/projects`：上传参考原图及可选 `mask_image`；未上传 Mask 时先调用 OpenAI 从原图生成 Mask，然后原图建模并按 Mask 执行 v2 网格分割
- `GET /api/projects/{id}`：读取完整项目快照
- `GET /api/projects/{id}/events`：SSE 进度
- `POST /api/projects/{id}/resegment`：按提示词/粒度从上传原图生成新的 OpenAI Mask，再复用基模按 Mask 分割
- `POST /api/projects/{id}/mask-chat`：对话生成 Mask
- `GET /api/projects/{id}/mask-candidate/{index}`：读取/下载 Mask PNG
- `POST /api/projects/{id}/segment-with-mask`：用当前 Mask 重分割
- `POST /api/projects/{id}/complete`：全部 `quick_cap`
- `POST /api/projects/{id}/retry`：指定部件 `quick_cap`
- `POST /api/projects/{id}/smart-uv`：对照 uv_test 调用 `POST /mesh/uv`
- `GET /api/projects/{id}/uv-preview`：智能 UV 布局预览
- `POST /api/projects/{id}/texture`：生成贴图并将该设置记为后续自动贴图偏好
- `POST /api/projects/{id}/recolor`：重写部件顶点色
- `GET /api/projects/{id}/model`：当前几何预览
- `GET /api/projects/{id}/textured-model`：当前贴图模型
- `POST /api/projects/{id}/export`：导出 GLB / OBJ / FBX
- `GET /api/settings`、`POST /api/settings/api-key`、`POST /api/settings/proxy`：本机设置

## 4. 数据与状态

每个项目位于 `jobs/smart/<project_id>/`：

```text
input.*
input_mask.*（首屏直接上传分割图时）
generated.glb
manifest.json
project.json
segment_rounds/round_NNN/
  segment.glb
  viewer.glb
  mask.png
  textured.glb
  revisions/revision_NNN/
    completed.glb
    assembled.glb
    textured.glb
exports/
```

- `manifest.json`：核心管线事实来源，保存远端 task ID、轮次、修订、积分和本地文件；
- `project.json`：前端状态快照与 SSE 数据；
- 远端下载 URL 不持久依赖，成功后立即保存本地文件；
- 分离位移只在 Three.js 中显示，不写入导出资产。

## 5. 实现计划

### 已实现

- 高模 H / 低模 P 双路径与各自面数校验
- 智能分割、首屏上传分割图、Mask 对话调整、v2 Mask 重分割
- 全部/单件 `quick_cap`
- 分割后和补全后贴图、PBR 与高质量选项
- 补全后自动重新贴图
- 补全后随机顶点色与稳定 palette seed
- Three.js 三维分离、部件点选、线框、辅助网格、平滑法线、可调 HDRI
- GLB / OBJ / FBX，多部件、合并、单件和 ZIP 导出
- 网络代理、双域名回退、任务轮询与本地持久化

### 上线前

1. 用真实账号分别回归高模 100k、低模 10k，并记录积分和耗时；
2. 验证 smartsegment 对贴图分割模型的材质保留情况，以本项目分割后贴图结果为最终标准；
3. 为任务增加可取消和服务重启后的自动恢复；
4. 以 `manifest.json` 作为唯一事实源，将 `project.json` 明确为可重建的 SSE 投影，消除手动双写遗漏风险；
5. 增加 `/api/projects/*` HTTP 集成测试，以及真实 API 的低频契约测试；
6. 增加磁盘项目列表、删除和归档，避免长期堆积；
7. 增加 API Key 服务端安全存储，生产环境禁止由前端读取；
8. 将进程内线程迁移到持久化任务队列；
9. 增加失败重试和幂等策略，避免重复扣费；
10. Blender 插件直接复用 `core/`，不要复制 API 编排逻辑。

## 6. 关键约束

- `mesh/complete.input` 必须是分割任务的 `seg_task_id`；
- Mask 重分割使用 `mesh/segment v2.0-20260430`；
- 分割任务 ID不能直接作为 `models/texture` 输入，需上传分割 GLB；
- 补全后必须重新贴图；
- PBR 会隐式要求贴图；
- FBX 的顶点色支持不如 GLB 稳定；
- HDRI、线框、辅助网格和分离效果仅属于预览。
