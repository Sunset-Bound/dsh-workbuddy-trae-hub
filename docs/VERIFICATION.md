# 1.4.10 验证记录

基于上游 f6ba642。Windows x64、Node 26.8.1，197 项单元测试通过。对照 [Windows 稳定更新源](https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml) 选择 0.4.0-rc.2。

在隔离目录使用 rc.2 npm 模块及 rc.1 桌面版内置运行时，分别执行两轮挂载和释放。实际调用 Cordis Context、LlmRuntime 和 WebServer，插件生命周期由测试工具驱动。覆盖五个默认渠道、登录路由、目录刷新、模拟流式请求、取消、限流和访问被拒。未使用生产账号，未测试完整 rc.2 桌面图形界面、在线授权或真实计费请求。

本地补丁以 1.4.8-rc.3 为基线。还原后 lib/panel.js、lib/providers/trae/renew.js、lib/trae-browser.js 与上游一致。前端从源码恢复严格布尔换绑判断及官网账号提示，并测试收起、取消、错误状态和取消后文件不变。

复测时按 .github/workflows/ci.yml 安装 rc.2 的四个宿主包，设置 HUB_HOST_FIXTURE 为隔离目录绝对路径、HUB_VERIFY_RUNTIME 为 1，执行 npm run smoke。

# 1.4.7 验证记录

Windows、Node 26.8.1。186 项单元测试通过。使用隔离宿主依赖运行 npm run smoke，覆盖 0.2.2-rc.5、0.3.0-rc.1 至 rc.5 和 next（本次为 0.4.0-rc.1）。

旧通道分别模拟 HTTP 403 带 4011/U002、普通 HTTP 403 和首个 SSE 错误明确拒绝访问。三者均返回 403 及 trae_access_denied，只发起一次请求。另测真实格式的 429 与 Retry-After。未连接生产上游或使用真实账号。

# 1.2.1 验证记录

Windows、Node 26.8.1。106 项测试通过。安装包解压后使用下列六组隔离依赖全部通过。使用 DSH 0.3.0-rc.5 在隔离 Web 配置安装并列出 1.2.1。未使用真实账号或生产会话，未验证完整桌面交互。

以包含工具结果的合成输入复现 8,530,583 和 8,530,962 字节的 WorkBuddy 请求，两次出站均为 8,323,070 字节。Trae 经协议转换后分别为 8,530,705 和 8,531,084 字节，精简后均为 8,323,070 字节。模拟上游返回正常流。另测 8 MiB 等值、超出 1 字节、不可精简的输入、指定的 422 拦截码、跨字节中文、单独 CR 和保持连接的结束帧。未使用原始用户请求或真实外部网关。

# 1.2.0 验证记录

以 v1.1.1 所在的 main 提交 17bfb08 为基础。Windows、Node 26.8.1，基线 89 项测试通过，升级后 96 项通过。

六套独立依赖分别为 0.2.2-rc.5、0.3.0-rc.1 至 rc.5。使用各版本实际适配器与简化的宿主生命周期，验证五个渠道挂载和卸载、账号状态、流式对话、UTF-8 分片、用量、慢读及取消。新增两家服务商的模拟 429 响应，验证 127 秒等待时间及 Bearer 字段脱敏。前端用 React 测试渲染器验证筛选、趋势、快照和认证入口。

未连接真实账号，未验证正式上游、完整桌面、Web 或 TUI 交互。下文为旧版记录，复现方法仍可使用。

# 1.1.0 验证记录

基线为 Sunset-Bound/dsh-workbuddy-trae-hub 的 9530618。保留上游协议实现、模型能力映射、设置和迁移语义。新版独立实现账号编辑器、授权会话管理和发布流程，拆分前端模块，重构账号存储、性能快照和兼容层。衍生作品继续适用 LICENSE 与 NOTICE。

## 兼容性分级

| 范围 | 已验证内容 |
|---|---|
| Windows，Node 26.8.1 | 共 89 项，包含原有 63 项及新增的组件、授权、账号导入、流处理、绑定和性能测试。使用合成数据。 |
| 0.2.2-rc.5 与 0.3.0-rc.1 至 rc.4 | 各自安装 DSH 依赖。使用简化的 Cordis 生命周期和真实适配器构造器，检查默认五个槽位、路由注册、卸载、账号分支、双渠道本地流、慢读与取消。 |
| Windows DSH 0.3.0-rc.4 | 在独立 DSH_HOME 安装到 web 配置，使用宿主生成的会话检查 status、auth、models、settings、performance 和未发起授权的 poll。六个接口均返回 200。 |
| 后续版本 | 适配层集中检查宿主 API。依赖声明允许同系列后续 0.3.0 RC 和 0.3.x 正式版。CI 另测 npm next，发现不兼容时需核对模型接口、UI 插槽和配置格式。 |

未使用真实账号请求授权、续期、模型生成、签到或扣费。未实测桌面 WebView 打开外部链接、完整 TUI、其他操作系统或尚未发布版本。未向远端推送或执行 GitHub Actions。模拟测试无法证明所有上游接口长期稳定。

## 复现

按 README 构建。仅在隔离配置中试装。Windows 依赖测试示例可将版本替换为矩阵中的任意一项。

```powershell
$v = "0.3.0-rc.4"
$env:HUB_HOST_FIXTURE = Join-Path $env:TEMP ("hub-host-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $env:HUB_HOST_FIXTURE | Out-Null
npm install --prefix $env:HUB_HOST_FIXTURE --ignore-scripts "@deepseek-ai/dsh-llm-pi-ai@$v" "@deepseek-ai/dsh-home-paths@$v" "@deepseek-ai/dsh-atomic-write@$v"
npm run smoke
Remove-Item Env:HUB_HOST_FIXTURE
```

## 性能测量

1.1 的对照测试见 [引擎测试](ENGINE.md)。以下保留 1.0 的历史测量。

运行 `node tools/metrics-bench.mjs`，可在末尾传入旧包解压后的 package 目录进行对照。每次 100 个模型、每个 64 个成功样本，预热 20 次后测量 200 次，固定时间且无数据变化。一次本地测量中，0.5.2 重复读取快照的中位耗时为 2.083 ms，1.0.0 为 0.012 ms。新样本、统计窗口到期、冷却结束时需要重新计算。该结果限于读取已有统计，不能用来推断上游生成速度。

## 回归边界

- test/core、panel 覆盖槽位编号、异常注册表、回滚、外部只读文件、禁用与隐藏、签到、余额和面板协议。
- test/catalog-sync、upgrade 覆盖 SQLite 目录、产品归属、分组降级、推理映射、上下文、目录差异与会话身份变更。
- test/performance 覆盖流式解析、超时、中断、统计与调度。test/client、login 覆盖入口注册、导入、错误恢复、授权隔离、取消与并发。
- 发布前需以授权测试账号另行复核真实登录与轮换、WebView、端到端生成和回退。不同进程同时操作同一配置没有全局事务。
