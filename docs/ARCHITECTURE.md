# Channel Hub 模块说明

## 启动与配置

lib/index.js 读取渠道注册表，绑定配置，再挂载渠道和面板。lib/preferences.js 负责配置结构、默认值、可写字段、动态读取和卸载清理。配置回调与持久化字段分开传递。模型和渠道开关仍通过各自的专用路由更新。

宿主更新配置时会原地更新引用。读取时调用 hubPreferences.read()，避免在启动时缓存结果。当前实现按单个活动宿主设计。热重载时只有最新绑定可以写入，旧实例退出不会清空新实例的写入函数。

## 渠道

lib/provider-runtime.js 按注册描述挂载渠道，并以渠道 ID 查找刷新句柄。WorkBuddy 只挂载一次，Trae 按槽位独立挂载。单个槽位失败时其他槽位继续加载。lib/channel-status.js 负责将产品的账号展示、额度和签到状态转换为统一结构。lib/panel.js 保留路由、聚合和兼容导出。

新增产品时先在渠道注册表定义类型与 ID，再在入口声明实例策略，在状态适配器中定义产品字段。账号管理和产品专用 UI 需单独适配。

## 前端

ui/hub-api.js 集中处理主面板的请求格式。ui/hub-status.js 管理轮询、取消和过期响应。ui/preferences.js 与 ui/model-editor.js 通过属性接收状态和操作。账号编辑、性能面板仍有各自的数据请求。修改 ui 后运行 npm run build 生成 lib/client.js。

## 验证

npm test 运行回归测试。test/architecture.test.js 覆盖重载、配置白名单、槽位隔离、状态转换和请求协议。npm run check 检查发布文件。将 HUB_HOST_FIXTURE 指向 DSH 宿主 package.json 所在目录后运行 npm run smoke。
