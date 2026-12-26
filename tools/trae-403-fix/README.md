# TRAE 403 错误识别修复

适用于 dsh-channel-hub 1.4.1 的指定原版文件。任务接口同时返回 HTTP 403、业务码 4011 和 access_rejected [U002] 时，向客户端返回 HTTP 403 和 trae_access_denied，避免误报为 429 限流。

只改错误处理。保留真正的 429、登录错误和成功响应的原有处理逻辑。脚本不联网，不修改请求头、授权或账号配置，也不能解除服务端限制。

## 安装

需要 Python 3.9 或更高版本，无第三方依赖。退出 DeepSeek Harness，备份插件目录。将下面的 PLUGIN_DIR 替换为 dsh-channel-hub 包根目录，先检查再应用。

```sh
python fix.py "PLUGIN_DIR" --check
python fix.py "PLUGIN_DIR"
```

重新启动应用。脚本会校验 lib/providers/trae 下 agent-task.js 和 index.js 的 SHA-256，遇到未知版本或自定义改动会停止。重复安装会跳过已修复的文件。

## 回退

退出应用后执行以下命令，再重新启动。

```sh
python fix.py "PLUGIN_DIR" --undo
```

仅包含差异补丁，不分发插件完整源码。上游项目为 [dsh-workbuddy-trae-hub](https://github.com/Sunset-Bound/dsh-workbuddy-trae-hub)。
