# 开发者接入入口

本项目不再维护一份与代码重复、容易过期的第二套 API 文档。

- 真实 API 链路、请求参数、状态和实现计划：[`docs/02-api-pipeline-and-plan.md`](../docs/02-api-pipeline-and-plan.md)
- 架构边界：[`docs/01-architecture.md`](../docs/01-architecture.md)
- 客户操作指南：[`tutorial/01-user-guide.md`](01-user-guide.md)

建议集成方直接复用：

- `core/tripo_client.py`：Tripo 请求、轮询、下载、代理和域名回退；
- `core/chatseg.py`：对话式 Mask 会话；
- `core/pipeline_smart.py`：生成、分割、补全、贴图和 manifest；
- `core/mesh_ops.py`：部件、顶点色和分离偏移；
- `core/exporters.py`：GLB、OBJ、FBX 导出。

不要从前端直接调用 Tripo，也不要把 API Key 写入浏览器包或 DCC 插件源码。
