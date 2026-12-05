# Changelog

本文件记录 `dsh-mcp-hub` 的变更。0.1.0 之前的历史请参见上游
[`dsh-mcp-manager` CHANGELOG](https://github.com/gainaixiaobing/dsh-mcp-manager)。

## 0.5.1

- **授权后「执行中」状态**：OAuth 完成或手动保存凭据后，到工具真正拉回来之间
  （重建连接 + 探针有几秒空档）显示转圈与「授权已应用，正在重连并拉取工具…」，
  不会再看起来像卡住。
- 同步完成判定以「工具数增加」为主信号（至少转 1.2 秒，避免一闪而过）；
  6 秒仍无工具则停止转圈并提示稍后自动刷新 / 手动点「探针」。
- `AuthPanel` 加 `key: server.serverName`，刷新后不再复用旧组件的同步状态。
## 0.5.0

- **授权完成后自动回到 DSH**：回调页拿到 token 后 1 秒自动 `location.replace(origin)`
  跳回 MCP 中心，并尝试关掉标签页；桌面端同时用 `open -a "DeepSeek Harness"`
  把应用窗口拉到前台，省掉手动切回的一步。
- 新增配置 `focusAppOnAuth`（默认 `true`）与 `appName`（默认 `DeepSeek Harness`）。
- `oauthStart` 接受 `origin` 参数（仅允许 http/https，长度截断 300），由前端
  `window.location.origin` 自动带上。
## 0.4.2

- **把 401 的原因讲清楚**：授权完成后记录「授权服务器实际签发的 scope」与「资源端在
  PRM 里要求的 scope」，两者不一致时授权区直接提示，例如
  「授权服务器签发的是 scope=auth_all，而该服务要求 scope=mcp——重签无法改变这一点」。
  这类服务（如某些网关）的授权服务器会无视请求的 scope，固定签发应用默认 scope，
  一键授权无法绕过，只能由服务端放行或手工粘贴带该 scope 的令牌。
- 老凭据启动时自动补一次 scope 诊断（只读 PRM + 写偏好，失败静默）。
- `authView` / `state` 的授权快照统一，新增 `tokenScope`、`scopeInfo` 字段（都不含密钥）。
## 0.4.1

- **修 OAuth token 被判 invalid_token**：资源端 `/.well-known/oauth-protected-resource`
  里的 `scopes_supported`（如 `mcp`）此前被忽略，授权 URL 不带 scope，
  授权服务器于是发了宽权限 token（如 `auth_all`），MCP 端点比对 scope 后回 401
  `invalid_token`。现在默认使用资源端声明的 scope。
- 授权成功后自动补一次探针，「探测失败 / 无工具」这类旧结论会自己刷掉；
  面板再补一次刷新跟上结果。
- 授权区重排：按钮 + 说明一行，已配置时按钮变「重新授权（浏览器）」；
  成功提示 8 秒后自动消失。
- 探针返回 401 / `invalid_token` 且已配置凭据时，授权区直接提示「服务端拒绝了当前凭据，
  多半是 scope 不足或 token 已失效，点重新授权」。
## 0.4.0

### 一键 OAuth 授权

- 新增 `lib/oauth.js`：按 MCP 规范实现授权码 + PKCE——资源/授权服务器元数据发现、RFC 7591 动态客户端注册、
  S256 PKCE、`127.0.0.1` 回环回调、`resource` 参数、token 交换与 refresh。
- 新增 API `oauthStart / oauthStatus / oauthCancel`（Web 通道与对话同源），面板每 1.2 秒轮询进度。
- 授权面板重做：主按钮「一键授权（浏览器）」+ 等待态「重新打开授权页 / 取消」，
  手动填写折叠成「手动填写 token」——两种方式并存，都能用。
- 凭据库支持 `kind: 'oauth'`：存 access/refresh token、过期时间与端点，视图只暴露掩码；
  过期前 90 秒自动续期。
- 新增配置 `openBrowser`（默认 `true`），无 GUI 环境可关掉自动弹窗。
- 测试 12 → 15 个，含一个本地 mock 授权服务器的端到端授权码流程。

## 0.3.1

- 修复桌面端「管理 API 不可用」：桌面只在 Host ready 时**收集一次** index 注入表，
  而 `createApiToken()` 原先在 `await manager.init()`（要 provisioning 所有受管条目）之后才注册，
  这次收集赶不上 → 页面拿不到 token → 全部请求 401。现在注入注册提前到 `apply` 第一行。
- 新增首选通道 `/api/mcp-hub/{state,action}`：走宿主 `connection.fetch` 精确路由，
  靠页面自带的宿主鉴权 cookie，**不依赖注入时序**，桌面端同样可用。
- 客户端双通道自动切换：`401/403` 时切到另一条通道并记住；GET 允许任意失败重试，
  POST 只在 401/403（未进业务逻辑）时重试，避免重复执行副作用。
- 旧通道 `/mcp-manager/api/*` + `x-mcp-manager-token` 保留为兜底。

## 0.3.0

- 新增**手动授权**：行内「详情 → 授权」支持 Bearer Token / API Key 头 / stdio 环境变量三种形态，
  保存即注入并生效。凭据单独存 `<DSH_HOME>/mcp-hub/credentials-<profile>.json`（0600），
  不进 connections 记录、不进导出片段，UI 只显示 `••••••abcd`。
- 受管/市场服务：授权持久；profile 静态行：仅本次运行生效（提示 + 清除后还原原始 config）。
- 修复：详情面板里的授权区缺失 `onChanged` 导致整个 main slot 崩溃（`ReferenceError`）。
- 修复：头部「工具」按钮显示原始 key `tools.title`。

## 0.2.1

- 修复：面板内容超出视口时无法滚动（宿主给的高度固定且外层不滚动），列表底部与页脚被裁掉。
  现在页签条固定在顶部，内容区独立滚动。
- 修复：`box-sizing` 缺失导致内容横向溢出 44px；`h3/p` 的浏览器默认外边距导致页头高出 60px。

## 0.2.0

界面重构：把「能用」做成「好用」。功能集合不变，只改信息架构与视觉层。

### 改动

- **一套设计令牌**：字号收敛到 4 档（11 / 12 / 13.5 / 18），圆角收敛到 3 档（6 / 8 / 12 与胶囊 999），
  颜色、层级、分隔线全部取自宿主主题变量（`--dsw-alias-*`），不再出现写死灰度。
- **首屏 chrome 从 6 段压到 4 段**：删掉两行纯文本统计、5 张大号状态卡与常驻的「工具中心」卡片；
  状态改为一条紧凑 KPI 条（点数字即筛选），工具中心改为页头「工具」按钮按需展开。
- **单条工具条**：搜索、来源分段、视图切换、新增 / 导入 / 导出合并到一行；标签与应用筛选只在有内容时出现。
- **列表改为两行行式表格**：列头与行共用同一套网格（服务 / 状态 / 操作），行内只留名称 + 来源徽章 + 端点 + 传输 + 工具数，
  标签最多铺 3 个（其余折叠成 `+N`）；探针 / 编辑 / 删除改为 hover 出现在行尾，开关常驻。
- **行详情**：点「详情」在原行下方展开（浅色底 + 细分隔线），承载探针历史与 stderr、标签编辑、备注编辑、工具 chips，
  不再让每行常驻 6-8 行文字。
- **市场改成可伸缩卡片网格**（`auto-fill minmax(244px,1fr)`）：图标/名字/厂商一行，摘要两行截断，底部一行动作，
  卡片 hover 有 1px 上浮与描边反馈。
- **布局修溢出**：补 `box-sizing:border-box` 与标题/段落 `margin:0` 重置，页头高度由 107px 回到 47px；
  内容宽度跟随侧栏剩余空间（上限 1360px），不再固定 960px 挤在左侧。
- **HTML 层字号/圆角归一**：清掉 `note.empty` 之类漏翻的键，探针成功率无历史时不再占位（提示挂到按钮 `title`）。

## 0.1.0

首个版本：在 `dsh-mcp-manager` v0.5.1 基础上扩展为「MCP 中心」。

### 新增

- **左侧栏入口**：注册 `sidebar.panellist` 图标 + `main` 页面（key = `mcp-hub`），点开即「MCP 中心」；设置页分区保留。
- **统一来源视图**：清单里出现 `origin: profile | managed | market` 三种来源，行内显示徽章；来源判定以「偏好里的市场溯源」优先。
- **标签系统**：自动标签（`origin:` / `transport:` / `status:` / `category:` / `vendor:` / `runtime-only` / `duplicate`）+ 用户自定义标签；清单顶部新增 **来源筛选** 与 **标签多选筛选（AND）**。
- **自助 MCP 市场**：
  - 目录源可增删（`marketAddSource` / `marketRemoveSource`），内置企查查目录，支持任意兼容 JSON 静态地址；
  - 目录拉取失败自动回落本地缓存（`<DSH_HOME>/mcp-hub/catalog-cache.json`）；
  - 条目 `${KEY}` 占位符在安装时就地取值；
  - 一键安装 / 卸载，安装后写 `prefs.market` 溯源（id/name/vendor/category/sourceId/installedAt）。
- **对话工具**：`mcp_hub_market_list`、`mcp_hub_market_install`。
- **Web API**：`marketList` / `marketSources` / `marketAddSource` / `marketRemoveSource` / `marketInstall` / `marketUninstall`。
- `state()` 返回 `market.sources` / `market.registries` / `market.cachePath`，并在 `summary` 里给出 `byOrigin` 与标签计数。

### 变更

- `isManaged()` / `declaredOf()` 改为「非 profile 且有受管记录」，使市场安装的服务仍可正常启停与编辑。
- 清单里的 `tags` 由 `inventory.decorateServers()` 统一计算（自定义 + 自动），不再在 `state()` 里覆盖。
- 插件名 `dsh-mcp-hub`；`webApi` 前缀沿用 `/mcp-manager/api`（客户端常量与服务端一致）。

### 兼容性

- 与 `dsh-mcp-manager` 的对话工具名相同，二者不可同时启用。
