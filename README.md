# DSH Channel Hub

在 DeepSeek Harness 的「渠道中心」统一管理 WorkBuddy 和 Trae 账号，查看剩余额度、选择模型、比较响应速度。

**当前正式版 v1.4.8**　[下载安装包](https://github.com/Sunset-Bound/dsh-workbuddy-trae-hub/releases/latest/download/dsh-channel-hub.tgz) · [下载 SHA-256 校验文件](https://github.com/Sunset-Bound/dsh-workbuddy-trae-hub/releases/latest/download/dsh-channel-hub.tgz.sha256) · [更新日志](CHANGELOG.md)

## 快速开始

1. 在 DSH 插件市场搜索 `dsh-channel-hub`，安装或更新后重启 DSH。也可以按下方说明手动安装。
2. 打开侧边栏的 **渠道中心 → 认证**，选择对应产品和区域，点击 **登录**。
3. 完成授权后返回渠道中心，点击 **刷新**，检查额度和模型同步状态。
4. 点击 **已选模型**，勾选需要使用的模型，再新建会话。

## 登录与换号

| 渠道 | 登录方式 | 注意事项 |
| --- | --- | --- |
| WorkBuddy 国内版、企业版、国际版 | 浏览器授权或导入 JSON | 先选对区域。授权期间保持认证面板打开，最长等待 15 分钟。 |
| Trae CN IDE | 浏览器授权、导入 JSON 或手动填写 | 本机回调等待 10 分钟。收起面板后仍会等待，点击「取消」可终止。 |
| Trae SOLO CN | 导入 JSON 或手动填写 | 选择对应产品，填写用户 ID 和有效 Token。 |

**浏览器授权**　点击「浏览器授权 → 打开授权页」，核对浏览器中登录的账号后完成确认。Trae 会在额度验证通过后保存配置。

**更换账号**　点击目标渠道的「换号」，勾选「确认替换此账号」，再选择登录方式。Trae 会检查目标账号是否已绑定其他本地渠道。换号后请新建会话。由环境变量管理的账号只读。

**导入配置**　支持选择、拖入或粘贴已授权的 JSON，最大 64 KiB。导入后约 30 秒生效。新增或删除账号槽位后需重启 DSH。

> 请只使用本人有权使用的账号。不要分享回调链接、Token 或授权文件。Trae 浏览器换号已通过模拟测试，真实账号换绑仍待完整验证。

## 日常使用

| 任务 | 操作 |
| --- | --- |
| 管理渠道 | 在「认证」中添加、改名或禁用渠道。禁用后保留模型选择。 |
| 查看额度与签到 | 在渠道列表查看余额，单独或批量签到，也可开启自动签到。WorkBuddy 企业账号跳过签到。 |
| 同步模型 | 点击「更新模型」立即查询。Trae 默认每 15 分钟同步，查询失败时可沿用缓存目录。 |
| 比较性能 | 在「性能」中查看首响、首段正文耗时、吞吐和缓存情况。保存快照可对比不同时间的表现。 |
| 选择会话渠道 | 默认固定账号，可按需启用[自适应调度](docs/PERFORMANCE.md)。 |

## 常见问题

- **显示已登录，但额度查询失败**　刷新后查看错误详情。若提示认证失效，重新授权。若提示访问被拒，请核对该账号的服务权限。
- **授权后浏览器无法连接本机**　保持 DSH 运行，取消旧授权后重新打开授权页。请勿刷新已过期的回调链接。
- **提示账号已绑定**　在服务商网站切换到目标账号，再从对应渠道发起授权。
- **模型列表没有更新**　点击「更新模型」，悬停查看同步时间。若配置了 `modelCatalogFile`，插件只使用自定义名单。

## 手动安装与升级

先运行 `dsh --version` 确认环境，备份个人数据和旧安装包，完全退出目标 DSH 实例。将页首的安装包和校验文件放入同一目录，在该目录执行命令。

Windows 示例使用 `desktop`，macOS 和 Linux 示例使用 `web`。请按实际配置选择 `desktop`、`web` 或 `tui`。图形认证面板仅在桌面版和 Web 版可用。

### Windows PowerShell

```powershell
$target = 'desktop'
$file = (Resolve-Path .\dsh-channel-hub.tgz).Path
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
  file=dsh-channel-hub.tgz
  if command -v sha256sum >/dev/null; then sha256sum -c "$file.sha256"; else shasum -a 256 -c "$file.sha256"; fi
  dsh plugin --profile web add "$PWD/$file"
  dsh plugin --profile web list dsh-channel-hub
)
```

安装后重新打开桌面应用，或运行 `dsh web --host 127.0.0.1 --port 0` 并访问终端显示的本地地址。迁移或回退前请阅读[运行与迁移指南](docs/OPERATIONS.md)。

## 开发与验证

使用 Node.js 22.19+ 的 22.x 或 24 及以上版本。以下检查无需真实账号。

```sh
npm ci --ignore-scripts
npm test
npm run check
```

前端源码位于 `ui/`，修改后请一并提交构建产物 `lib/client.js`。发布前按 [CI 配置](.github/workflows/ci.yml) 准备隔离宿主依赖，设置 `HUB_HOST_FIXTURE` 后运行 `npm run release`。

[测试范围](docs/VERIFICATION.md) · [安全说明](SECURITY.md) · [来源](NOTICE) · [MIT 许可证](LICENSE)

本项目为非官方社区插件，包名为 `dsh-channel-hub`，运行时标识为 `dsh-connect`。
