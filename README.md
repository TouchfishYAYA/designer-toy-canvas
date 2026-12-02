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
