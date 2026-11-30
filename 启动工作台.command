#!/usr/bin/env bash
# 在 Finder 里双击本文件即可启动工作台（macOS 会在「终端」中运行它）。
cd "$(dirname "$0")"
bash ./start.sh
status=$?
if [ $status -ne 0 ]; then
  echo ""
  echo "启动失败（退出码 $status）。请把上面的报错内容截图反馈。"
  echo "按回车键关闭本窗口。"
  read -r _
fi
