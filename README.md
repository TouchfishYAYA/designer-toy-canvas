# AI 智能分割、补全与模型导出

本地单屏 3D 工作台：图片生成高模/低模 → 智能分割 → 对话调整 Mask → `quick_cap` 补全 → 贴图/PBR → 部件分离查看 → GLB、OBJ、FBX 导出。

## 启动

Windows：

```powershell
copy .env.example .env
pip install -r requirements.txt
cd frontend
npm install
npm run build
cd ..
uvicorn backend.smart_app.main:app --reload --port 8000
```

macOS / Linux——`start.sh` 会自动建虚拟环境、装依赖并打开浏览器：

```bash
bash start.sh
```

开发前端时另开终端：

```powershell
cd frontend
npm install
npm run dev
```

打开 `http://localhost:5173`。生产构建由后端在 `http://localhost:8000` 提供。

## 节点工作流

工作台默认打开节点画布。左侧节点库添加节点，中间拖动节点标题调整位置，右侧设置参数。点选输出端口，再点同类型输入端口即可连接，也可以直接拖线。

- 从参考图开始，默认链路是「参考图 → 图像生成 Mask → 图片生成基模 → 按图像 Mask 分割 → 3D 预览」。已有分割图可以在参考图节点一并上传，直接接到建模和按 Mask 分割。用「已有项目」继续处理已有的分割模型。
- 同一输出可以分出多条线，例如把分割结果分别接到「补全模型」和「生成贴图」。修改模型的节点各自创建项目副本，分支的结果互不覆盖。
- 「运行此节点」会先执行缺少结果的上游节点，再重新执行所选节点。「运行工作流」按依赖顺序执行，复用本次页面已完成的节点。改动参数或连线会使受影响的输出重新计算。
- 节点位置、参数和连线保存在当前浏览器。刷新后需要重新选择本地图片。已生成的模型仍保存在服务端，可通过项目 ID 重新接入。

## 切割与燕尾榫

在节点库的「建模」中添加「切割与燕尾榫」。连入分割模型后打开卡片，或直接打开卡片使用默认圆柱或导入本地 STL、OBJ、GLB。编辑器支持划线切割、燕尾榫、拆分预览、撤销和 STL 导出。输入需为封闭静态实体，节点内的编辑在浏览器执行。编辑会话在同一页面内保留，刷新前请导出 STL。

节点集成了 Dovetail Studio，源码和许可见 [Dovetail Studio](frontend/public/dovetail/README.md)。

## 用 Agent 操作画布

在画布顶部打开「画布 Agent」，可以按当前工作流生成添加节点、设置参数和连线的方案。确认应用后可手动运行。要操作单个模型，可用「模型指令」节点或 3D 工作台的同类入口。

Agent 根据当前画布的部件标签、选中项和项目状态选择操作。视图指令直接更新 Three.js 画布，补全、贴图、UV、分割和 Mask 指令通过现有项目接口执行，进度与结果由 SSE 推送。也可以继续用鼠标和原有按钮操作。

`.env` 中配置 `OPENAI_API_KEY` 后可使用自由描述。未配置密钥或启用 `TRIPO_MOCK=1` 时，Agent 支持「展开到 60%」「重置视角」「显示网格线」和「隔离当前部件」等固定指令。

## 文档

- [项目架构](docs/01-architecture.md)
- [真实 API 链路与实现计划](docs/02-api-pipeline-and-plan.md)
- [完全客户向使用指南](tutorial/01-user-guide.md)
- [开发者接入入口](tutorial/02-integration-guide.md)
- [在 Mac 上运行](tutorial/03-macos-setup.md)

## 分发给其他机器

```powershell
cd frontend; npm run build; cd ..
python scripts/make_bundle.py
```

产出 `build/segmant-<日期>.zip`：含预构建前端，拷到 macOS / Linux 后只需 Python 3.10+，不打包 `.env` 与 `node_modules`。

## 验证

```powershell
$env:TRIPO_MOCK="1"
python scripts/smoke_test.py
cd frontend
npm run build
```

Mock 只用于不消耗积分的开发回归；正式工作流默认要求真实 Tripo API Key。
