# DSH Channel Hub 1.2.5

DeepSeek Harness 的本地渠道中心，统一管理 WorkBuddy 和 Trae。沿用插件包名 `dsh-channel-hub`、运行时标识 `dsh-connect` 与第 1 版注册表。非官方社区项目，按 MIT 许可证分发。

## 1.2.5 WorkBuddy 与 Trae 自动续期

运行期间，WorkBuddy 国内版扫码账号和 Trae CN 默认槽位在到期前 3 天尝试续期。续期按账号加锁，临时失败后逐步延长重试间隔。Trae 仅同步同账号且持有同一续期令牌的旧版配置。授权被撤销后需重新登录。

## 1.2.4 Trae 4011 自动切换任务通道

若 Trae 渠道报 `4011`（`access_rejected [U002]`）或被界面显示为「API 密钥无效」，但渠道中心显示已登录、积分正常，那是上游从 2026-12-21 起对部分账号的 `llm_utils_chat` 通道拦截，重新登录无法解决。本版在收到该 4011 时自动改用官方客户端同款的 `create_agent_task` 任务通道，并在本次运行内记住该账号后续直接走任务通道。支持流式正文与思考链、工具调用、思考档位和图片上传。环境变量 `DSH_TRAE_AGENT_TASK=1` 可强制只走任务通道，`=0` 可关闭自动切换。

## 1.2.3 TRAE 模型下架同步

线上目录完整时自动移除不再提供的模型，目录不完整时保留上次可靠结果。

## 1.2.2 Trae 在线模型同步

启动和定时刷新时自动发现当前账号可见的新模型。点击「更新模型」立即查询，悬停同步状态查看补充的模型和更新时间。

## 1.2.1 长会话与流式响应

如果 WorkBuddy 出现 HTTP 422、bili_gate_oversize_refusal_unattributed_bytes，先确认加载本版，再重试一次。两个渠道均按最终 JSON 的 UTF-8 字节数检查 8 MiB 上限。超过时，默认会在本次发送副本中精简部分内容，保留首尾并加入省略提示。原会话文件保持原样。性能页显示最近一次精简的大小和数量。精简会损失部分上下文，处理精确数据时请分段读取原文。

需要完整上下文时，可在启动 DSH 前设置 `DSH_HUB_CONTEXT_MODE=strict`，超限将直接提示分拆。详见[处理顺序和限制](docs/PERFORMANCE.md#长会话保护)。

## 1.2 渠道诊断

打开「渠道中心 → 性能」，按模型或槽位搜索，勾选「仅看异常」。每张卡片显示最近 16 次首响、失败分布和冷却剩余时间。认证或权限异常可以直接进入认证页。使用历史快照时，冷却时间以保存时刻为准。诊断只读取已有请求记录，无需消耗额外积分。

默认仍使用指定账号。只有开启调度池后，冷却才会影响新会话选路。已绑定的对话不会自动改用其他账号。详见[故障判断与恢复](docs/PERFORMANCE.md)。

## WorkBuddy 返回 401

如果显示已登录，但对话报错 `workbuddy upstream client (http 401)`，请按 [WorkBuddy 401 恢复指南](docs/WORKBUDDY-401.md) 核对账号、重新授权并测试新会话。升级插件不会恢复已撤销的授权。

## 1.1 性能更新

Trae 使用新的流式转换器，首段直接发出，后续仅合并本次已经收到的事件。WorkBuddy 后台巡检最多同时处理四个账号。性能页可展开「查看耗时分解」，保存快照后可观察各模型的首响变化。可选的 adaptive 模式根据近期成功率、延迟波动和并发负载选择新会话渠道。默认继续固定账号。

## 安装与升级

1. 运行 `dsh --version`。1.1 系列已验证 0.3.0-rc.4 的 Windows Web 安装和启动。0.2.2-rc.5、0.3.0-rc.1 至 rc.5 均经过隔离依赖测试。后续 0.3.x 版本仍需验证宿主接口。
2. 完全退出目标 DSH 实例。升级前私下备份个人 DSH 数据目录和旧安装包。避免同时加载同名或同标识的 Connect 分支。含 Qoder、重复槽位、未知版本的注册表应先在独立目录处理。
3. 把安装包和同名 .sha256 文件放在固定目录。在该目录运行以下命令。选择 desktop、web 或 tui 中的一个配置，图形认证页仅在桌面和 Web 可用。

### Windows PowerShell

```powershell
$target = 'desktop'
$file = (Resolve-Path .\dsh-channel-hub-1.2.4.tgz).Path
$expected = (Get-Content -Raw "$file.sha256").Trim().Split(' ')[0]
if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $expected) { throw 'SHA256 mismatch' }
dsh plugin --profile $target add $file
if ($LASTEXITCODE -ne 0) { throw 'Installation failed' }
dsh plugin --profile $target list dsh-channel-hub
```

### macOS 与 Linux

```sh
(
  set -eu
  file=dsh-channel-hub-1.2.4.tgz
  if command -v sha256sum >/dev/null; then sha256sum -c "$file.sha256"; else shasum -a 256 -c "$file.sha256"; fi
  dsh plugin --profile web add "$PWD/$file"
  dsh plugin --profile web list dsh-channel-hub
)
```

重新打开桌面应用，或运行 `dsh web --host 127.0.0.1 --port 0`。浏览器使用终端打印的本地链接。回退时先退出 DSH，再移除本版，安装原包并恢复同一时间点的数据备份。

## 登录和换号

打开「渠道中心 → 认证」。默认有四个 WorkBuddy 槽位和一个 Trae 槽位。

| 账号 | 操作 |
| --- | --- |
| WorkBuddy 国内、企业、国际 | 选对区域，点击「登录 → 浏览器授权 → 打开授权页」。在服务商页面完成确认，保持认证页打开，等待自动更新。也可导入授权 JSON。 |
| Trae CN IDE、SOLO CN | 点击「登录」，选择或拖入已授权的 JSON，或点击「填写账号信息」，选择产品，填写自己的用户 ID 与有效 Token。已有完整配置时优先导入以保留其他字段。 |
| 现有账号 | 点击「换号」，核对槽位并勾选替换确认。外部环境变量管理的槽位只读。切换身份后请新建对话。 |

浏览器授权有效期最长 15 分钟。收起面板会停止等待。已提交的换号无法通过关闭面板撤回。导入文件上限 64 KiB，支持粘贴。格式检查无法确认账号的服务权限。导入后约 30 秒生效，新增或删除槽位后需重启。仅使用本人有权使用、来源可信的配置，尤其要核对自定义网关。不要把凭据发给 AI 或上传到仓库。项目不读取或解密桌面登录材料。

## 功能与兼容

- 渠道管理支持多账号、改名、分区、禁用、隐藏、模型开关和目录差异。禁用渠道保留原有模型选择。
- WorkBuddy 支持服务端目录、上下文探测、积分和每日签到。企业账号跳过签到。Trae 启动时和运行期间（默认每 15 分钟）通过倍率查询同步线上新增模型，点击「更新模型」会立即查询。按产品和分组过滤，保留本地目录作为回退。指定 modelCatalogFile 时仅使用自定义名单，关闭 rateEnabled 时不查询线上目录。线上模型元数据按产品和账号单独缓存，重启时可回退至 7 天内的记录。悬停同步状态可查看额外模型与同步时间。未手动指定思考档位时优先采用模型在当前分组声明的默认档位。
- 保留自动签到偏好、单独及批量领取、额度与账单补查。默认只读刷新。
- 保留流式输出、工具调用、会话绑定、可选调度、超时与取消。性能页提供首响、首段正文、吞吐、缓存、趋势和本地快照。
- [运行与迁移](docs/OPERATIONS.md) · [调度与性能](docs/PERFORMANCE.md) · [安全](SECURITY.md) · [变更记录](CHANGELOG.md) · [来源](NOTICE)

## 构建

使用 Node 22.19+ 的 22.x 或 24+。安装开发依赖后，测试与构建不需要真实账号。

```sh
npm ci --ignore-scripts
npm test
npm run check
npm run release
```

`ui/` 为前端源代码，`lib/client.js` 是构建产物。请提交二者以保持直接加载能力。常规 npm pack 可生成便于调试的包。release 额外压缩服务端空白并输出 SHA-256。适配器、React 等由宿主提供，不新增运行时依赖。源码包内的 docs/VERIFICATION.md 说明测试矩阵和限制。
