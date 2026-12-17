# 项目架构

## 目录职责

```text
core/
  config.py           环境配置
  tripo_client.py     Tripo REST、轮询、下载、代理与按站点鉴权
  llm.py              Tripo 兼容对话、视觉分析与部件标签
  pipeline_smart.py   生成、分割、补全、贴图及 manifest
  mesh_ops.py         部件解析、顶点色、替换和三维分离偏移
  exporters.py        GLB、OBJ、FBX 和 ZIP
backend/smart_app/
  main.py             FastAPI 编排、SSE 和文件响应
  tripo_session.py    请求与后台任务的凭据隔离
  jobstore.py         本地项目快照
frontend/
  src/tripoSession.ts 内存凭据与可选的标签页会话存储
  src/main.ts         产品状态与交互
  src/api.ts          本地后端客户端
  src/Viewer.ts       Three.js 预览
scripts/
  smoke_test.py       不消耗积分的核心回归
  blender_glb_to_fbx.py
jobs/smart/           运行时项目数据，不属于源码
```

`core/` 不依赖 FastAPI 和浏览器，可被命令行或未来 Blender 插件直接复用。前端只访问本地后端，Tripo Key 不进入前端构建产物。

## 数据流

```text
Browser
  ↕ REST + SSE
FastAPI
  ↕ synchronous core calls in worker threads
Pipeline
  ↔ Tripo v3
  ↔ Tripo v3/openai/chat/completions
  ↔ local GLB/JSON files
```

当前 localhost 版本使用进程内线程和 SSE。生产多用户部署需要改为持久化任务队列，但不应改变 `core/` 的阶段接口。

## 状态模型

- 项目：一次上传图片和同一基模；
- 分割轮次：同一基模上的不同智能分割或 Mask 分割结果；
- 修订：某个分割轮次的全量补全或单部件重补结果；
- 当前模型：激活轮次下最新修订；没有修订时为分割结果；
- 贴图：挂在分割轮次或修订上，永远对应具体几何版本。

`manifest.json` 是核心任务和产物事实来源，`project.json` 是前端状态快照。

## 显示与资产

- HDRI、曝光、环境旋转、线框、辅助网格和三维分离仅用于预览；
- 分离不修改模型节点变换；
- 分割结果使用 Mask 匹配出的顶点色，补全后按部件名继承颜色。缺少可用 Mask 时，补全使用稳定的随机配色。
- 贴图模型优先使用原材质；

完整链路见 `[02-api-pipeline-and-plan.md](02-api-pipeline-and-plan.md)`。
