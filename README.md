# AI 智能分割、补全与模型导出

本地单屏 3D 工作台：原图生成 Tripo Mask → 图片生成高模/低模 → 按 Mask 分割 → 对话调整 Mask → `quick_cap` 补全 → 贴图/PBR → 部件分离查看 → GLB、OBJ、FBX 导出。

点击「开始创造」后，上传原图可直接建模并智能分割，也可以上传分割图，或在「对话调 Mask」中用当前 Tripo 账号生成 Mask 候选，再按 Mask 重新分割。

## 启动

### Docker Compose

在项目根目录执行，首次构建会在容器内编译前端并安装 Python 依赖。

```bash
mkdir -p .docker-config
cp -n .env.example .docker-config/.env
docker compose up -d --build --wait
```

打开 [本地工作台](http://127.0.0.1:8000)。服务只绑定本机，端口被占用时可在启动命令前加 `PORT=8123`。

- 容器只读挂载 `.docker-config/.env`，供部署者配置模型名、代理和运行参数。请勿填入用户密钥。离线演示设 `TRIPO_MOCK=1`，手动修改配置后执行 `docker compose restart workbench`。
- 模型和任务记录保存在宿主机的 `jobs/`。执行 `docker compose down` 停止并移除容器后，配置和项目数据都会保留。
- 镜像未包含 Blender。导出 FBX 需要 Tripo 转换服务，保留顶点色建议使用 GLB。

### 直接在本机运行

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

## 连接 Tripo

打开「连接设置」，选择国内站或国际站，输入对应的 Tripo API Key，点击「验证并连接」。验证只查询该站点的余额。画布 Agent、模型指令、Mask 识别、姿态增强分析和 3D 任务共用此 Key，具体权限与费用由 Tripo 账号决定。对话走 [国内站](https://developers.tripo3d.com/zh/docs/openai-compat-chat) 或 [国际站](https://developers.tripo3d.ai/en/docs/openai-compat-chat) 的 `/v3/openai/chat/completions`，默认模型为 GPT-6 Astra（`gpt-6-astra`），对话按用户当前选中的 Tripo 账号计费，无需 OpenAI Key。部署者可用 `TRIPO_CHAT_MODEL` 选择相应站点支持图片和 JSON 输出的模型。对话请求体上限为 4 MiB，大图使用压缩副本。

- 默认保存在当前页面内存，刷新需要重新输入。勾选「刷新后保留密钥」后，验证成功的密钥会以明文写入当前标签页的 `sessionStorage`。不同站点独立保存。会话恢复或复制标签页可能保留副本。离开共用设备前点击「清除全部密钥」，并关闭其他副本。
- 同源请求通过 `Authorization: Bearer …` 和 `X-Tripo-Region: cn` 或 `intl` 传给后端。前端仅在验证、对话或可能调用 Tripo 的操作时附带密钥。后端按请求和后台任务在内存中使用，不在配置、项目、URL 或响应中保存密钥。清除后已提交的后台任务仍可继续。旧版写入过的密钥不会自动删除，升级时请移除旧配置中的密钥，必要时轮换。
- 部署请使用 HTTPS，禁止代理、日志和监控记录凭据请求头。浏览器会话存储仍可能被同源恶意脚本读取，服务端也能接触转发中的密钥。普通本地模式仅供单人使用。平台上的[独立页面部署](deploy/README.md)使用登录闸门和账号工作区，隔离任务记录、模型、草稿和请求凭据。

## 节点工作流

工作台默认打开节点画布。左侧节点库添加节点，中间拖动节点标题调整位置，右侧设置参数。点选输出端口，再点同类型输入端口即可连接，也可以直接拖线。

- 从参考图开始，默认链路是「参考图 → 图像生成 Mask → 图片生成基模 → 按图像 Mask 分割 → 3D 预览」。已有分割图可以在参考图节点一并上传，直接接到建模和按 Mask 分割。用「已有项目」继续处理已有的分割模型。
- 同一输出可以分出多条线，例如把分割结果分别接到「补全模型」和「生成贴图」。修改模型的节点各自创建项目副本，分支的结果互不覆盖。
- 「运行此节点」会先执行缺少结果的上游节点，再重新执行所选节点。「运行工作流」按依赖顺序执行，复用本次页面已完成的节点。改动参数或连线会使受影响的输出重新计算。
- 节点位置、参数、连线和已缓存的图片保存在当前浏览器。清除站点数据后需要重新选择本地图片。已生成的模型仍保存在服务端，可通过项目 ID 重新接入。

## 图片摆姿态

在左侧点「＋ 添加姿态流程」，或在「画布 Agent」输入 `搭建姿态建模工作流`，点「生成方案」再点「应用方案」。两种方式都只在空白处添加 9 张卡片，不改原有连线，也不会启动生成任务。添加模板无需密钥。手动搭建时，添加两次「图片输入」，分别将图片用途设为动作图和外观图。用途是卡片标注，实际用途由连到的端口决定。

| 卡片 | 连接的上游 | 输出 |
| --- | --- | --- |
| 图片摆姿态 | 动作图、绑骨模型输入 | 保留蒙皮和骨骼的可动 GLB |
| 模型操作台 | 图片摆姿态 | 手动确认的姿态 PNG |
| 生成前视图 | 模型操作台的姿态图、角色外观图 | 角色前视图 |
| 生成后视图 | 生成前视图、同一张角色外观图 | 角色后视图 |
| Tripo 多视图建模 | 生成前视图、生成后视图 | 带贴图的基模 |
| 基模预览 | Tripo 多视图建模 | 3D 预览和 GLB 下载 |

1. 分别点击或拖入动作图和角色外观图。动作图用于识别肢体动作，外观图用于生成角色的脸、服饰和材质。在「绑骨模型输入」中导入带蒙皮的双足 GLB / FBX（贴图内嵌，最大 150 MB），或选「使用标准人偶」。静态模型需要先绑骨。
2. 点「模型操作台」标题，自动执行尚未完成的本地识别和骨架求解。动作图支持 JPG、PNG、WebP，最大 10 MB。识别器支持真人 17 点和卡通 22 点 YOLO，使用肩、肘、腕、髋、膝、踝共 12 点求解。「图片摆姿态」可切换标准人体和卡通短肢。若需要裁剪多人照片或手动起步，可以把「绑骨模型输入」直接接到「模型操作台」，在台内选图或直接调关节。
3. 拖关节中心点自由移动，沿箭头平移，沿圆弧旋转。手腕和脚踝支持 IK，另有固定关节、镜像、撤销和重做。拖空白处旋转镜头，滚轮缩放。点「确认并输出姿态图」输出无控件的黑底 1024 × 1536 PNG。关闭只保存草稿，保留上一次确认图。模型、动作图、姿态、固定点和镜头存在当前浏览器的 IndexedDB，删除节点会清除相应草稿。
4. 在「连接设置」配置 Tripo 密钥。前视图默认使用标准生成，选择「Tripo 增强分析」会额外将外观图和姿态图发给 Tripo 视觉对话接口并消耗相应积分。前视图、后视图和多视图建模是三次独立的云端任务，真实调用可能分别计费。
5. 选最右侧「基模预览」并点「运行此节点」，只执行该分支未完成的上游。也可先分别运行两张视图卡片并下载图片。并排检查两张图，选「返回调整」保留已生成的图，选「确认并生成模型」才提交多视图建模。完成后可从建模或预览卡片下载 GLB。已有前后视图也可用两张「图片输入」直接接建模卡片。

本地识别使用 `POST /api/pose/detect`。前后视图分别通过 `POST /api/pose/views/front` 和 `POST /api/pose/views/back` 提交，成功后由 `GET /api/projects/{project_id}/view` 读取。建模通过 `POST /api/pose/multiview` 提交前后视图和确认标记。模拟模式下视图为占位图，仅用于验证连线和审核流程。

### 本地识别配置

将已授权的 `yolo26s-pose.pt` 和 `best22.pt` 放到根目录 `.pose-weights/`，也可通过 `POSE_WEIGHTS_DIR` 指定存放这两个文件的目录。Docker Compose 从宿主机环境或根目录 `.env` 读取该变量，只读挂载目录。更换路径后重新执行 `docker compose up -d --wait`。容器已安装识别依赖，直接运行 Python 时请在工作台虚拟环境中另装 `python -m pip install -r requirements-pose.txt`。

识别接口 `POST /api/pose/detect` 使用独立 CPU 进程，首次调用按需加载并校验 [权重摘要](core/pose_detector/model.json)。识别和编辑无需 API 密钥。权重不进入镜像或分发包，未配置权重时仍可手动摆姿、取景和导出。编辑器使用独立的 [前端入口](frontend/pose/index.html) 和 Three.js 版本，不改变原有 3D 预览器。

## 节点切割与燕尾榫

在节点库的「建模」中添加「切割与燕尾榫」。连入分割模型后打开卡片，或直接打开卡片使用默认圆柱或导入本地 STL、OBJ、GLB。编辑器支持划线切割、燕尾榫、拆分预览、撤销和 STL 导出。输入需为封闭静态实体，节点内的编辑在浏览器执行。编辑会话在同一页面内保留，刷新前请导出 STL。

节点集成了 Dovetail Studio，源码和许可见 [Dovetail Studio](frontend/public/dovetail/README.md)。

## 用 Agent 操作画布

在画布顶部打开「画布 Agent」，可以按当前工作流生成添加节点、设置参数和连线的方案。确认应用后可手动运行。要操作单个模型，可用「模型指令」节点或 3D 工作台的同类入口。

Agent 根据当前画布的部件标签、选中项和项目状态选择操作。视图指令直接更新 Three.js 画布，补全、贴图、UV、分割和 Mask 指令通过现有项目接口执行，进度与结果由 SSE 推送。也可以继续用鼠标和原有按钮操作。

在「连接设置」验证 Tripo 密钥后可使用自由描述。未配置密钥或启用 `TRIPO_MOCK=1` 时，Agent 支持「展开到 60%」「重置视角」「显示网格线」和「隔离当前部件」等固定指令。

## 重新分割
工作台「重新分割」与「开始创造」一样，复用已有基模，按提示词和粒度重新智能分割；也可先生成 Mask 候选，再用 `mesh/segment` 的 `ref_image` 重分割，不重新建模。

## 保形修复

确认分件后，点击「下一步：保形修复」。可以使用本地几何修形，或启用 AI 图片参考来指导补面。修复候选可与原模型对比，检查通过后才能应用。

## 工作台切割与燕尾榫

选中一个部件，在右侧部件卡片下方的「切割」面板点击「切割」，然后在 3D 场景上拖出切线。右键调整视角，Esc 取消切割模式。
切割会贯穿所选部件并封闭切面，成功后保存新修订并选中 A/B 两块，未编辑部件保持不变。
选中同一切口的两块，在「切割」面板点击「增加 Key」展开燕尾榫设置，可调整尺寸、高度、顶部比例、配合间隙、位置和交换两侧。
金色线框在当前模型上实时预览。点击「应用 Key」生成凸榫与凹槽并保存，关闭设置会取消预览。
每组切面只生成一次 Key，切面配对随项目保存。使用现有分离滑块检查结果，使用主界面的导出功能导出模型。

切割前会在工作副本上合并重合顶点、清理重复/退化面、统一面方向，并尝试封闭简单开口，成功后提示封口数量。不会用凸包或体素重建改变外形；复杂开口、多面共边、无厚度曲面等无法自动修复的情况会停止并保留原模型，可先补全或修复再切割。编辑部件使用纯色材质，不保留其原贴图；未编辑部件保留原几何。
切割计算在浏览器本机执行，不调用 Tripo，不消耗 API 积分。配合间隙为比例，模型坐标和单位保持原样。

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
python -m unittest discover -s scripts -p 'test_*.py'
cd frontend
node --test pose/pose.test.mjs tripoSession.test.mjs
npm run build
```

设置 `POSE_TEST_WEIGHTS=1` 可用 Ultralytics 自带的公开样例测试本机推理。将标准人偶导入 Blender、仅选中角色网格和骨架导出 FBX 后，可设置 `POSE_TEST_FBX` 为该文件路径运行前端往返测试。Mock 只用于不消耗积分的开发回归，正式建模默认要求真实 Tripo API Key。
