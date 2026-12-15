# Changelog

本文件记录 `dsh-mcp-depot` 的变更。

## 未发布

- **修 `mcp_depot_list` / `mcp_depot_apps` 输出被宿主判为非法**：`output.schema`
  漏声明了实际产出里的 `app.domain`/`app.owner`/`app.registrar`、`summary.byOrigin`、
  `summary.tags`，以及 `origin: "market"`、应用来源 `source: "tag"`。因为 schema 是
  `additionalProperties: false`，宿主校验直接报
  `"value.servers[n].app.domain" is not a declared property`，整次调用失败。
  现在补全声明，并新增 `test/schema.test.mjs`：用真实 manager/存储造出 profile、
  managed、market 三种来源，跑只读工具后按各自 `output.schema` 严格校验，防止再漂移。

- **修 `mcp_depot_prefs` 输出被宿主判为非法**：同一类漂移——`ui` 只声明了
  `autoProbe`，实际还返回自定义市场目录源 `ui.registries`；`server` 只声明了
  `pinned`/`tags`/`note`/`app`，实际还返回 `market`、`scopeInfo`、`probe`、`history`。
  因 `additionalProperties: false`，`action=get`/`patch`/`ui` 三个分支全部报
  `"value.ui.registries" is not a declared property`。现在把这两块提成
  `prefsUiSchema()` / `serverPrefsSchema()` 并补全声明，测试同步覆盖 patch/ui 两个写分支。

- **全量改用 `mcp-depot` 自有标识**：兜底 API 改为 `/mcp-depot/api`、
  请求头 `x-mcp-depot-token`、注入全局 `__MCP_DEPOT_TOKEN__`；受管条目前缀改为
  `mcp-depot-`；连接/偏好存储迁至 `<DSH_HOME>/mcp-depot/`（启动时自动从旧目录复制，
  旧文件保留）；凭据存储也从 `mcp-hub/` 迁至 `mcp-depot/`；localStorage 键改为
  `dsh-mcp-depot:view`。
  同时移除所有指向其它插件的署名与撞名说明，仅按 MIT 要求保留 LICENSE 版权行。

## 0.7.0

- **对话工具统一改名为 `mcp_depot_*`**：现在 21 个工具全部叫 `mcp_depot_*`
  （`mcp_depot_list`、`mcp_depot_probe`、`mcp_depot_market_install`…）。
  面板与偏好存储不受影响（工具名从不落盘）。

- **按域名查归属，自动出归属标签**：连接地址里的域名在线查一次「这域名是谁的」，
  查到持有者就打 `owner:<公司名>`（`lib/domain-lookup.js`）。数据源按顺序互补：
  注册局 RDAP 直连（`.com`/`.net` → Verisign，`.org` → PIR，`.io`/`.ai` → Identity Digital，
  其余按 IANA bootstrap 现取；不用 `rdap.org` 这类聚合站，它会 403 非浏览器 UA）→
  `.cn` 等无 RDAP 的后缀回落 CNNIC WHOIS → 还查不到就读 TLS 证书的 `O=`（跳过
  `O=github.com`、`*.example.com` 这种把域名填进 O 的情况）→ 约 5s 后端口 43 兜底。
  隐私保护是常态，所以 `owner`（持有者）和 `registrar`（注册商）分开返回、互不顶替：
  `microsoft.com` / `github.com` 的注册商都是 MarkMonitor，拿它当持有者会把一堆大公司
  标成同一家。泛称（`Domain Administrator`）、隐私代理（DNStination 等）、随机串一律当没查到，
  查不到就只留 `domain:` 标签。`owner:` 参与「按标签」分组（🏢），目录里的 `vendor:` 仍是行内元信息。
  查询结果常驻内存，缺失的在 `snapshot()` 后后台补，不阻塞面板渲染；`domainLookup: false` 可整体关掉。

## 0.6.0

- **确定插件名为 `dsh-mcp-depot`**：npm 包名、插件 id（`cordis.patch.yml` 的 `name`）、
   客户端 id 保持一致——DSH 按 `name` 匹配 loader 条目，三者必须一致。

- **修「按标签」视图里同一个服务出现两次**：市场安装会把目录里的 `category` / `vendor`
  写成自动标签（`category:调研分析`、`vendor:CaziMedia（独立服务）`），而标签视图是
  多维度列组，于是同一个服务既出现在「分类:调研分析」「厂商:…」组里，又出现在它自己的
  标签组里。现在 `category:` / `vendor:` 归为元信息：只在服务行上显示成 chip，
  不参与分组，也不出现在标签筛选条上（`lib/apps.js#groupServersByTag`、
  清单筛选条同步）。

- **修「清单里删掉、市场页还显示已安装」**：市场安装会往 prefs 里写一条市场溯源标记，
  在清单页删除时只删了受管记录、标记留着，市场页于是永远把该条目算成已安装。
  现在两处都清（`remove()` 同时清标记），并且市场页额外用「当前还活着的 serverName」
  过滤一遍（`catalog.installed({ live })`），静态行或历史残留也不会再冒出幽灵条目。

- **标签改成真正的交叉筛选**：以前筛选逻辑就是「与」（选两个标签只剩同时满足的服务），
  但每个标签旁边的数字始终是全局个数——选了「内网」之后「研发」还显示总数，
  点下去常常直接变空，用起来就像只支持单维度筛选。
  现在按分面口径算（`lib/inventory.js#facetTagCounts`，host 通过新增的 `tagFacets` 动作下发）：
  未选中的标签显示「在当前其它筛选下再加它还剩几个」，选中过的显示自身总数保持稳定、
  不因别的标签跳变；计数为 0 的标签变灰禁用，点之前就知道是空集。
  已选中的标签即使被别处筛空也仍留在条上（否则取消不掉），附 tooltip 说明「与」的语义。
- **市场默认源改名**：内置源的 label 之前写成「企查查 MCP 目录」，实际是社区目录
  （145 个条目，不止企查查），改为「社区 MCP 目录」。
- **插件不再内置任何具体 MCP**：删掉 `VENDOR_CATALOG` / `APP_CATALOG` 两张产品表，
  归组改为从服务自身的事实推导——按连接地址的可注册域名（`mcp.example.com` →
  `example.com`）自动分组，没有 URL 的本地服务退到服务名前缀。
  插件因此不认识云效 / Jira 之类的具体产品，也不会把任何人的自建服务或内网域名
  写进代码；新增测试守着这条线（模块不再导出目录，同域多主机自动归为一组）。

- **编辑/新增改为右侧抽屉**：以前表单插在清单上方，从列表深处点「编辑」时它开在视口之外，
  看起来像按钮坏了。现在固定贴右滑出（560px）+ 遮罩，头部常显「来源 · 传输 · 工具数」上下文，
  表单区自己滚、底部「取消 / 保存」常驻；点遮罩或按 Esc 关闭，打开时焦点落到第一个输入框。
- **「按应用」改名「按域名」**：标题就是可注册域名，卡片副标题保留主机名与厂商信息；
  域名可以在卡片上手动重命名（只存本地偏好），恢复自动识别随时可退回。
- **只有 1 个服务的域名也独立成卡片**：以前只有 ≥2 个服务的分组才进卡片区，
  单个服务全被塞进「独立服务」区，标题只剩一行「独立服务」。
- **新增「按标签」视图**：视图切换变成「按域名 / 按标签 / 平铺」。标签是多维度的——
  一个服务打了两个标签会出现在两组里；没打标签的进「未分组」，一个都不会丢。
  自动标签（`origin:*` / `status:*` / `runtime-only` / `duplicate`）不参与分组，
  `domain:*` 例外——它就是自动分组本身。
  新增 `lib/apps.js#groupServersByTag()`，host 算好后随 `state.tagGroups` 下发。
- **域名自动打成标签**：有连接地址的服务自动带 `domain:<域名>` 标签，
  「按标签」视图切过去就按域名分好了组，不需要手工打标；本地（无 URL）服务落在「未分组」，
  可以自己打标归类。域名标签是自动派生的元信息，会随服务地址变化，不写进偏好文件。
- **修「清单 / 市场」两个 tab 看起来都被选中**：底线原来画在 tab 栏容器上，整条贯通，
  未激活的 tab 露出它，于是两个都有黑线；而激活项的线压在同色底边上，等于没区分。
  现在底线改由每个 tab 自己画——激活是品牌色 2px + 正文色 + 650 字重，未激活是淡灰底线。
- 面板筛选区重做：选中态统一为「✓ + 染色底 + 深边框」，三组筛选（状态 / 来源 / 视图）都加可见标题，
  状态组补「全部」，计数为 0 的项置灰不可点（点进去必然是空列表）。
  空列表会列出当前生效的筛选并提供「清除筛选」。

## 0.5.2

- **OAuth 令牌自动续期**：凭据进入到期前 5 分钟的窗口就用 `refresh_token` 换新，换完立刻
  重新注入连接——以前只在「保存授权」那一刻续期，令牌过期后要等 401 才发现。
- 三条触发路径共用一份调度（`lib/refresh.js`）：应用开着时的 60 秒定时扫描、启动时补扫一遍、
  打开 MCP 中心时随面板轮询就地续期、调用工具前兜底续期。
- 续期状态进授权区：`正在自动续期…` / `自动续期失败：<原因>` / `已过期（无 refresh_token）`；
  失败按 5 分钟退避重试，成功有 60 秒冷却，避免 15s 轮询把 token 端点打爆；同一服务并发只续一次。
- 新增 `lib/credentials.js#credentialFreshness`：`none / static / fresh / expiring / expired`，
  host 与面板用同一套判定。
- 新增配置 `autoRefresh`（默认 `true`）：关掉后退定时扫描、面板续期与调用前兜底一起停。
- 修复 `credentialsPath` 没有从插件配置透传的问题（此前只能放在默认路径，测试也没法隔离）。
- **面板工具数以探针实测为准**：`toolCount` 取探针 `tools/list` 的真实件数，不再只看「工具是否注册进全局表」；
  服务连通但工具未注册时显示实测数量并标注「工具未注册」，不再误报「无工具」。
- **启动时给 profile 静态行补注入凭据**：这类行由宿主按 patch 创建，插件重启后不会重建，
  以前会丢掉 `Authorization` 头导致一律 401；现在 `init()` 后统一补一次，并顺带探针刷新面板。
- 探针失败给出可行动的说明：DNS 解析失败会点名域名并说明「不是令牌或 scope 问题」，
  连接拒绝/超时也分别说清，不再只显示 `fetch failed`。
- **修复「刚续期的新令牌立刻 401」**：注入凭据后 `ctx.loader.update` 返回，但宿主重建 fiber 是异步的，
  紧接着的探测/调用还带着旧 `Authorization` 头——服务端把「旧令牌已失效」报成 `invalid_token`，
  看起来像新凭据也没用。现在注入后最多等 3 秒确认运行配置真的换上了新头。
- **续期请求补齐 `resource` 与 `scope`**（RFC 8707）：授权码换 token 带了这两个参数，续期却没带，
  授权服务器会按默认受众签发。响应不回 `scope` 时沿用原值，不把 scope 弄丢。
- **401 触发一次强制续期**：探针被 401 拒绝且凭据可续期时，立即换新并重探，不等令牌自然到期
  （限 5 分钟一次，避免真·scope 不匹配时反复打 token 端点）。
- 面板不再自相矛盾：上次探测 401 时授权区提示「当前凭据不可用，请重新授权」，
  状态 chip 显示「探测失败」、工具数显示「工具数未知」，不再写「无工具 / 0 个工具」。
- **筛选区重做，选中状态不再靠猜**：状态 / 来源 / 视图三组都带可见小标题，选中一律是
  「染色底 + 深边框 + ✓ + 加粗」，未选中是透明无边框——此前选中与未选中都是白底细边，
  鼠标点完的黑色焦点框还会被误读成选中。状态组补了「全部」，点过的零计数项不再留下一个
  点不开的空列表。
- 空列表说清原因：列出当前生效的筛选（状态 / 来源 / 标签 / 应用 / 搜索词）并给「清除筛选」，
  不再只有一句「当前筛选下没有可显示的 MCP 服务」。
- 计数为 0 的状态 / 来源项直接置灰不可点（选中项除外），避免点进必然为空的组合。
- 鼠标点击不再留焦点框，只有键盘导航才画 `:focus-visible` 环。
- **修复「点编辑没反应」**：编辑面板固定渲染在列表上方，从列表深处点「编辑」时面板开在
  视口之外、页面只是被顶下去一点，看起来就像点击无效。现在打开时把面板滚到视口中央并聚焦
  第一个输入框，另加入场动效。
- 测试 17 → 26：新增探针实测工具数、profile 行启动注入、DNS 错误分类、续期参数、
  401 强制续期、注入时序竞态六个用例。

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
  这类服务的授权服务器会无视请求的 scope，固定签发应用默认 scope，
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
- 旧通道 `/mcp-depot/api/*` + `x-mcp-depot-token` 保留为兜底。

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

首个版本：MCP 中心——统一管理本机已接入与手头要接入的 MCP 服务。

### 新增

- **左侧栏入口**：注册 `sidebar.panellist` 图标 + `main` 页面（key = `mcp-hub`），点开即「MCP 中心」；设置页分区保留。
- **统一来源视图**：清单里出现 `origin: profile | managed | market` 三种来源，行内显示徽章；来源判定以「偏好里的市场溯源」优先。
- **标签系统**：自动标签（`origin:` / `transport:` / `status:` / `category:` / `vendor:` / `runtime-only` / `duplicate`）+ 用户自定义标签；清单顶部新增 **来源筛选** 与 **标签多选筛选（AND）**。
- **自助 MCP 市场**：
  - 目录源可增删（`marketAddSource` / `marketRemoveSource`），内置企查查目录，支持任意兼容 JSON 静态地址；
  - 目录拉取失败自动回落本地缓存（`<DSH_HOME>/mcp-hub/catalog-cache.json`）；
  - 条目 `${KEY}` 占位符在安装时就地取值；
  - 一键安装 / 卸载，安装后写 `prefs.market` 溯源（id/name/vendor/category/sourceId/installedAt）。
- **对话工具**：`mcp_depot_market_list`、`mcp_depot_market_install`。
- **Web API**：`marketList` / `marketSources` / `marketAddSource` / `marketRemoveSource` / `marketInstall` / `marketUninstall`。
- `state()` 返回 `market.sources` / `market.registries` / `market.cachePath`，并在 `summary` 里给出 `byOrigin` 与标签计数。

### 变更

- `isManaged()` / `declaredOf()` 改为「非 profile 且有受管记录」，使市场安装的服务仍可正常启停与编辑。
- 清单里的 `tags` 由 `inventory.decorateServers()` 统一计算（自定义 + 自动），不再在 `state()` 里覆盖。
- 插件名 `dsh-mcp-depot`；`webApi` 前缀 `/mcp-depot/api`（客户端常量与服务端一致）。
