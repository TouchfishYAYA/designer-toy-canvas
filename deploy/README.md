# 平台独立页面

访问 [潮玩工作台](https://wxdemo.tripolabs.com/designer-toy/)。使用平台现有登录闸门，无需在 Demo 广场登记。部署目录为 `/data/designer-toy-canvas`，容器只在 `127.0.0.1:8775` 接收连接。部署不会修改平台代码或 Ray 服务。

- 只传输已提交的 `Dockerfile`、`.dockerignore`、依赖文件、`backend/`、`core/`、`scripts/`、`frontend/`、`deploy/` 到 `releases/<Git短哈希>/`。禁止上传本机的 .env、个人配置或 jobs。
- `jobs/` 由容器用户 10001 写入。仅将已授权的两个 CPU 算法权重放在只读挂载的 `weights/` 中，按 `core/pose_detector/model.json` 校验。权重不能放在前端目录。
- 在发布版本目录中设置 `export RELEASE=<Git短哈希>`，执行 `docker compose -f deploy/compose.yaml build`。用独立临时容器跑测试和真实姿态推理。确认无活跃工作后执行 `docker compose -f deploy/compose.yaml up -d --no-build --wait`。确认健康后将 `current` 符号链接指向该版本。
- 在 `/data/demo-auth-gate/apply-nginx.sh` 的 `SNIPPETS` 登记 `[designer-toy.conf]=/data/designer-toy-canvas/current/deploy/nginx-designer-toy.conf`。确认其他片段与当前线上文件一致再运行该脚本。访问首页和 API 时匿名用户均应被引导到登录页。
- 接口鉴权子请求只转发平台登录 Cookie。后端向固定的主站 `/v1/me` 核验身份，按账号隔离任务、文件、草稿和浏览器存储。不得记录请求头。用户在工作台自行填写 Tripo 密钥。
- 回滚时从保留的旧版本目录用旧的 RELEASE 再执行启动命令，切回 current 后再应用 Nginx 片段。首次安装需下线时仅移除新增片段及其登记，执行 nginx -t 后重载，保留用户数据。
