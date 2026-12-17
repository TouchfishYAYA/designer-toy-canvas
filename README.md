# AI 智能分割、补全与模型导出

本地单屏 3D 工作台：原图生成 OpenAI Mask → 图片生成高模/低模 → 按 Mask 分割 → 对话调整 Mask → `quick_cap` 补全 → 贴图/PBR → 部件分离查看 → GLB、OBJ、FBX 导出。

点击「开始创造」后，先使用上传原图由 OpenAI 理解部件并生成纯色 Mask，再由 Tripo 根据原图生成基模，最后将该 Mask 作为 `ref_image` 调用网格分割。拆分描述和粒度用于 OpenAI 生成 Mask。「对话调 Mask」沿用同一原图生成流程。在 `.env` 配置 `OPENAI_API_KEY`，图片模型通过 `OPENAI_IMAGE_MODEL` 设置（默认 `gpt-image-2.5-sunburst`）。此步骤由 OpenAI 单独计费；采用 Mask 后的模型分割仍使用 Tripo。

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

## 节点切割与燕尾榫

在节点库的「建模」中添加「切割与燕尾榫」。连入分割模型后打开卡片，或直接打开卡片使用默认圆柱或导入本地 STL、OBJ、GLB。编辑器支持划线切割、燕尾榫、拆分预览、撤销和 STL 导出。输入需为封闭静态实体，节点内的编辑在浏览器执行。编辑会话在同一页面内保留，刷新前请导出 STL。

节点集成了 Dovetail Studio，源码和许可见 [Dovetail Studio](frontend/public/dovetail/README.md)。

## 用 Agent 操作画布

在画布顶部打开「画布 Agent」，可以按当前工作流生成添加节点、设置参数和连线的方案。确认应用后可手动运行。要操作单个模型，可用「模型指令」节点或 3D 工作台的同类入口。

Agent 根据当前画布的部件标签、选中项和项目状态选择操作。视图指令直接更新 Three.js 画布，补全、贴图、UV、分割和 Mask 指令通过现有项目接口执行，进度与结果由 SSE 推送。也可以继续用鼠标和原有按钮操作。

`.env` 中配置 `OPENAI_API_KEY` 后可使用自由描述。未配置密钥或启用 `TRIPO_MOCK=1` 时，Agent 支持「展开到 60%」「重置视角」「显示网格线」和「隔离当前部件」等固定指令。

## 重新分割
工作台「重新分割」与「开始创造」一样，从上传原图直接生成 OpenAI MASK。重新分割的提示词和粒度用于 OpenAI 部件划分，再将新 MASK 作为 Tripo `mesh/segment` 的 `ref_image` 分割已有基模，不重新建模。

## 超级补全

选中一个部件或合并组后，点击「超级补全」。程序按当前分割 Mask 从上传原图中提取对应区域，保留原图颜色与纹理，其他区域置为白底；裁剪并加留白后，通过 Tripo `image-to-model` 生成独立模型。仅保留这一种方式。结果窗口显示实际建模输入，可下载图片、预览模型并微调后应用到场景。

「核对原图、MASK 与裁剪位置」提供同坐标叠加图和裁剪回填图。二维裁剪矩阵及其逆矩阵记录原图、Mask 和输入图之间的坐标关系；裁剪图独立居中，不能直接与整幅原图比较大小和位置。宽高比例不一致的 Mask 会被拒绝。

Tripo 独立图生模型的三维坐标不能由二维裁剪逆矩阵精确恢复。程序以生成时保存的场景部件为固定参考，忽略用于拟合的微小孤立碎片，通过表面配准估计统一缩放、旋转和平移；原网格不因此被清理。手动微调叠加在自动变换之后，重复预览或应用不会累积变换。可下载三维对齐矩阵和误差报告，形状差异仍可能需要手动调整。「下载对齐模型 GLB」包含当前微调；「下载 Tripo 原始 GLB」保留 API 返回的坐标。

## 工作台切割与燕尾榫

选中一个部件，在右侧部件卡片下方的「切割」面板点击「切割」，然后在 3D 场景上拖出切线。右键调整视角，Esc 取消切割模式。
切割会贯穿所选部件并封闭切面，成功后保存新修订并选中 A/B 两块，未编辑部件保持不变。
选中同一切口的两块，在「切割」面板点击「增加 Key」展开燕尾榫设置，可调整尺寸、高度、顶部比例、配合间隙、位置和交换两侧。
金色线框在当前模型上实时预览。点击「应用 Key」生成凸榫与凹槽并保存，关闭设置会取消预览。
每组切面只生成一次 Key，切面配对随项目保存。使用现有分离滑块检查结果，使用主界面的导出功能导出模型。

切割前会在工作副本上合并重合顶点、清理重复/退化面、统一面方向，并尝试封闭简单开口，成功后提示封口数量。不会用凸包或体素重建改变外形；复杂开口、多面共边、无厚度曲面等无法自动修复的情况会停止并保留原模型，可先补全或修复再切割。编辑部件使用纯色材质，不保留其原贴图；未编辑部件保留原几何。
切割计算在浏览器本机执行，不调用 OpenAI / Tripo，不消耗 API 积分。配合间隙为比例，模型坐标和单位保持原样。

验证：`cd frontend; node --test tests/dovetail.test.js`；后端：`python scripts/test_dovetail.py`。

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
