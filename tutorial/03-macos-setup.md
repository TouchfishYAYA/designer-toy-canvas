# 在 Mac 上运行分离模型工作台

整包已经把前端预先构建好了，**Mac 上只需要 Python，不需要 Node.js，也不用编译**。

## 一、准备 Python（只做一次）

打开「终端」（Terminal），执行：

```bash
python3 --version
```

看到 `Python 3.10` 或更高就可以跳到第二步。如果提示未找到或版本太低，任选一种安装：

- **官网安装包**（推荐，双击下一步即可）：<https://www.python.org/downloads/macos/>
- **Homebrew**：`brew install python@3.12`

## 二、解包并启动

1. 把 `segmant-<日期>.zip` 拷到 Mac 上，双击解压。
2. 进入解压出来的文件夹，**双击「启动工作台.command」**。
3. 首次启动会自动创建虚拟环境并装依赖，约 1–3 分钟，终端里能看到进度。
4. 装完浏览器会自动打开 <http://127.0.0.1:8000>。

> 如果双击提示「无法打开，来自身份不明的开发者」：在文件上**右键 → 打开**，再点「打开」确认一次即可；之后双击就正常了。
>
> 也可以完全不用双击，在终端里进入该文件夹后执行 `bash start.sh`。

关闭终端窗口或按 `Ctrl+C` 即停止服务。之后每次启动只需几秒。

## 三、填 API Key

打开「连接设置」，选择国内站或国际站，通过「前往 Tripo 控制台」获取对应站点的 API Key，填写后点「验证并连接」。建模、画布 Agent 和对话调 Mask 共用这一个密钥。

默认刷新后需重新输入，勾选「刷新后保留密钥」会把密钥写入标签页的会话存储。共用设备请勿勾选，用完后请点「清除全部密钥」。调用时密钥经过后端，工作台不会把密钥写入 `.env`。

## 四、可能遇到的两件事

**连不上 Tripo。** 如果在用 Clash 等代理软件，打开它的「系统代理」开关即可——后端会自动读取 macOS 的网络代理设置。也可以在 `.env` 里写死：

```
TRIPO_PROXY=http://127.0.0.1:7890
```

端口按代理软件实际配置填。

**导出 FBX 提示找不到 Blender。** FBX 需要本机 Blender 才能保留顶点色。装了官方版（`/Applications/Blender.app`）会被自动找到；装在别处就在 `.env` 里指明：

```
BLENDER_PATH=/Applications/Blender.app/Contents/MacOS/Blender
```

不想装 Blender 就导 GLB —— 颜色和贴图都不会丢。

## 五、端口被占用

默认 8000。想换端口：

```bash
PORT=8123 bash start.sh
```

## 想在 Mac 上改前端代码

整包里带了 `frontend/src` 全部源码。改完需要 Node.js 18+ 重新构建：

```bash
cd frontend
npm install
npm run build
```

构建产物写回 `frontend/dist`，重启后端即生效。
