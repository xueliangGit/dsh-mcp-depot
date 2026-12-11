# dsh-mcp-depot

**MCP 中心** —— 一个左侧栏入口，统一管理本机 *全部* MCP 服务；并内置一个**可以自己加目录源**的 MCP 市场。

> 基于 [gainaixiaobing/dsh-mcp-manager](https://github.com/gainaixiaobing/dsh-mcp-manager)（MIT）扩展而来，
> 补齐了它明确不做的三件事：**市场**、**统一来源视图**、**标签筛选**。

## 它解决什么问题

DSH 里的 MCP 服务有三个来路，通常散落在三个互不相识的地方：

| 来路 | 落在哪 | 谁看得见 |
| --- | --- | --- |
| 手工 / cc-switch 写进 profile | `cordis.patch.yml` 的 `@deepseek-ai/dsh-mcp-client` insert 行 | 只有读 loader 的插件 |
| 面板里新增 | 插件的受管存储 JSON | 只有该插件 |
| 市场安装 | 各家自己的表 | 只有那家市场 |

于是出现「连接器显示 0 个 MCP」这种局面——不是 bug，是**统计口径**：它只数自己装的。

`dsh-mcp-depot` 的口径只有一条：**`ctx.loader.entries()` 里所有 `@deepseek-ai/dsh-mcp-client` 条目**。
所以自定义的、面板加的、市场装的，天然在同一张表里，并各带一枚来源徽章：

- `自定义` —— profile 静态声明（改动只对本次运行生效，持久化请导出 patch）
- `面板新增` —— 面板里手工添加并持久化到受管存储
- `市场` —— 从目录源安装（受管存储 + 溯源信息）

## 界面

单页两个 tab：

```
┌ MCP 中心 ─────────────────────────────────────────────────────────────┐
│ 清单 │ 市场                                                           │
├───────────────────────────────────────────────────────────────────────┤
│ ⬢ MCP 中心                                    [工具] [体检] [刷新]   │
│   统一管理本机全部 MCP 服务……                                         │
│ ┌───────────────────────────────────────────────────────────────────┐ │
│ │ ● 6 已连接  ● 0 停用  ● 0 无工具  ● 0 失败  ● 0 待生效           │ │
│ │                              [全部探测]  成功率 92%  [自动探测 ○] │ │
│ └───────────────────────────────────────────────────────────────────┘ │
│ [🔍 搜索服务]  [全部|自定义|面板新增|市场]   视图 [按域名|按标签|平铺] [+新增][导入][导出] │
│ 标签 [#内网 1] [#测试 1] [🏢畅捷通 2] [🌐chanjet.com 2]                │
│ ┌ 服务 ──────────────────────────────── 状态 ──────── 操作 ─────────┐ │
│ │ ☆ codegraph  自定义  mcp__codegraph__*  10 个工具      ● 已连接  ⏻ │ │
│ │   stdio · 24 个工具 · 3.1k tokens · #内网  #测试        [探针][编辑][删除] │
│ └───────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────┘
```

要点：

- **状态即筛选**：KPI 条上的数字本身就是按钮。
- **两行一行**：第一行是谁、从哪来；第二行怎么连、有多少工具。其余全部收进「详情」。
- **操作不占位**：探针 / 编辑 / 删除 hover 才出现，开关常驻（它是状态，不是动作）。

## 功能

### 清单（统一视图）

- 三种来源同表显示，行内徽章区分；顶部可按 **来源** / **状态** / **标签** 过滤，支持多标签 AND 与关键词搜索
- 三种视图：**按域名**（按连接地址的可注册域名自动归组，插件不内置任何产品表）、**按标签**（多维度列组：用户标签 + 由域名派生的域名标签 + 查到的归属公司）、**平铺**
- **域名归属**：按连接地址的域名在线查「这域名是谁的」，查到就自动打 `owner:<公司名>` 标签，并能按公司分组；持有者（`owner`）和注册商（`registrar`）分开记，不拿代理注册商冒充持有者。数据源、能查到什么、查不到时怎么办见下文 [域名归属](#域名归属这域名是谁的)
- 标签筛选是交叉的（与），且每个标签旁的数字是**分面计数**：显示「在当前其它筛选下再加它还剩几个」，选中过的显示自身总数保持稳定
- 启停 / 编辑 / 删除、握手探针（真实 `initialize` + `tools/list`，含延迟、协议版本、工具数、stderr、错误码与 20 次历史）
- 工具中心与在线试用（走 `ctx.tools.execute` 的 guard，先 `dryRun` 校验参数）
- Token 账本（每个服务的工具 schema 占多少上下文）、接入片段（DSH patch / Cursor / VS Code / Claude Code / Codex）
- 导入（扫 Claude Desktop、Cursor、Windsurf、VS Code、Cline、Zed、Continue，或直接贴 `mcpServers` JSON，先预览冲突）
- 导出（patch YAML / `mcpServers` JSON / Markdown / 诊断报告）、静态体检、存储修复

### 域名归属（这域名是谁的）

连接地址里的可注册域名会在线查一次「这域名归谁」，查到就打 `owner:<公司名>` 标签。
不内置任何公司名表——查的是注册局的公开数据，不是我们的猜测。

三个来源按顺序互补，前一个答不上来才问下一个：

| 顺序 | 来源 | 覆盖 |
| --- | --- | --- |
| 1 | 注册局 RDAP | 直连 Verisign（`.com`/`.net`）、PIR（`.org`）、Identity Digital（`.io`/`.ai`）等；表里没有的 TLD 按 IANA bootstrap 现取 |
| 2 | 注册局 WHOIS | 配了服务器的后缀才走：`.cn`（CNNIC）、`.io`、`.co`、`.me`。RDAP 已经答上来就不必问 |
| 3 | TLS 证书 | 前两步都拿不到持有者时，读对端证书的 `O=`——服务端自己声明的运营主体 |

单次查询 8 秒超时，失败即放弃，绝不抛错打断清单；首次遇到没内置地址的 TLD 还要现取
一次 IANA bootstrap（单独给 20 秒，之后常驻内存）。不走 `rdap.org` 这类聚合站：
它对非浏览器 UA 直接返回 403。

**持有者和注册商不是一回事，绝不混用**：

| 字段 | 回答的问题 | 例子 |
| --- | --- | --- |
| `owner` | 这域名归谁 | `畅捷通信息技术股份有限公司`、`Microsoft` |
| `registrar` | 挂在哪家注册商 | `MarkMonitor`、`Alibaba Cloud Computing` |

`.com` 大厂的 registrant 普遍被隐私保护，registrar 却常是同一家代理——
`microsoft.com`、`github.com`、`openai.com` 全是 `MarkMonitor`。
拿它顶替持有者，会把一堆不相干的公司标成同一家，比不标更糟，所以宁可留空。

**查不到就不猜**，只留 `domain:<域名>`。以下一律当没查到：

- 隐私占位与隐私代理：`REDACTED FOR PRIVACY`、`Data Redacted`、`DNStination` 这类
- 泛称：`Domain Administrator`、`Registrant`
- 代理生成的随机串：`f7b925f02a61…-DONUTS`
- 通配符证书，或证书里把域名填进 `O`：`O=*.chanjet.com`、`O=github.com`

实测（2026-12）：

| 域名 | owner | registrar |
| --- | --- | --- |
| `chanjet.com.cn` | 畅捷通信息技术股份有限公司 | 阿里云计算有限公司 |
| `aliyuncs.com` | Alibaba Technology（证书） | — |
| `microsoft.com` | Microsoft（证书） | MarkMonitor |
| `chanjet.com` | 查不到（通配符证书） | Alibaba Cloud Computing |
| `github.com` | 查不到（证书 O 是域名） | MarkMonitor |

标签与分组：

- `owner:<公司名>` 参与「按标签」视图分组，图标 🏢——同一家公司的多个域名自动并到一组
- 目录里人工核过的 `vendor:<厂商>`（🏷️）只当行内 chip，不参与分组；两者共存、互不覆盖
- 「按域名」分组卡的副标题优先显示持有者，鼠标悬停显示注册商

查询是**只读**的：不碰凭据、不写盘，结果只留在进程内存（最多 256 条）。
面板每 15 秒轮询一次，顺手把没查过的域名丢到后台——所以新服务第一次出现时只有
`domain:`，下一轮才有 `owner:`，渲染不会等网络。查不到的域名 6 小时内不重试
（注册信息不会几分钟就变）。不想要这个行为写 `domainLookup: false`。

### 授权（一键 OAuth / 手动）

服务需要 token / API Key 时，在行内「详情 → 授权」里填即可，不用改 `cordis.patch.yml`：

| 类型 | 用途 | 注入位置 |
|---|---|---|
| Bearer Token | 多数 SaaS 的 `Authorization: Bearer <token>` | `headers`（streamable-http） |
| API Key 头 | `X-Api-Key: <key>` 之类 | `headers`（streamable-http） |
| 环境变量 | 本地 stdio 进程读的环境变量 | `env`（stdio） |

- 凭据存在 `<DSH_HOME>/mcp-hub/credentials-<profile>.json`（目录 `0700`、文件 `0600`），**不写进** `connections-*.json`，也不会出现在导出片段里；列表与对话里只显示 `••••••abcd`
- 受管 / 市场安装的服务：保存后重新 provision，**持久生效**，重启仍在
- profile 静态行（例如手写在 patch 里的服务）：只能改本次运行的条目 `config`，重启失效——面板会明确提示。要长期生效请把 header 写回 patch，或把该服务改成受管接入
- 「清除」会撤销注入：受管服务重新 provision 去掉 header，profile 行还原成注入前的原始 config（含 `${ENV}` 原文）

#### 一键授权（OAuth 2.1 + PKCE）

面向支持 OAuth 的 HTTP MCP 服务（Atlassian、GitHub、各类云 SaaS）：在「详情 → 授权」点 **一键授权（浏览器）**，插件会自动完成整套握手，浏览器里同意一次即可，不用手工找 token。

1. 读服务端 `/.well-known/oauth-protected-resource`，拿到授权服务器；
2. 读 `/.well-known/oauth-authorization-server`（或 OpenID 配置）；
3. 按 RFC 7591 动态注册一个公共 client（`token_endpoint_auth_method: none`）；
4. 生成 PKCE（S256）与 `state`，在 `127.0.0.1:0` 起一个只等回调的临时端口；
5. 打开系统浏览器；同意后回调页会**自动跳回 DSH**（1 秒）并尝试关掉标签页，同时把 DSH 应用窗口拉到前台——正常情况下不用手动切回来；
6. 用授权码换 token（带 `resource`，RFC 8707），存进凭据库并立刻注入、重启连接。

- 列表里显示「有效期至 … · ••••abcd」，不会出现明文
- **自动续期**：凭据进入到期前 5 分钟的窗口就会用 `refresh_token` 换新，换完立刻重新注入连接；
  三条路都会触发——应用开着时的 60 秒定时检查、打开 MCP 中心（面板轮询时就地续）、调用工具前兜底
- 续期状态在授权区可见：`正在自动续期…` / `自动续期失败：<原因>` / `已过期（没有 refresh_token）`；
  失败只告警、不阻塞调用，`refresh_token` 被吊销时按 5 分钟退避重试，避免反复打 token 端点
- 定时续期可以用 `autoRefresh: false` 关掉（面板与调用工具前的兜底也会一起停）
- 授权服务器不支持动态注册（没有 `registration_endpoint`）时，面板会提示改用「手动填写」
- 不想自动弹浏览器可在插件配置里写 `openBrowser: false`，UI 里仍有「重新打开授权页」链接
- 不想让插件唤起 DSH 窗口可写 `focusAppOnAuth: false`；自定义应用名用 `appName: <名字>`（默认 `DeepSeek Harness`）
- 授权服务器如果无视请求的 scope、固定签发应用默认 scope（只发 `auth_all` 而端点要求 `mcp`），面板会把两边的 scope 都摆出来并说明「重签无用」
- 「手动填写 token」折叠在下面（Bearer / API Key 头 / stdio 环境变量），给不支持 OAuth 或想直接贴 token 的场景

#### 面板 API 的两条通道

| 通道 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| 首选 | `GET /api/mcp-hub/state`、`POST /api/mcp-hub/action` | 宿主 `connection` 层的 Fetch 路由，页面自带鉴权 cookie | 桌面端与 `dsh web` 都通，**不依赖 index 注入时序** |
| 兜底 | `/mcp-manager/api/*` | 请求头 `x-mcp-manager-token`（宿主注入 `window.__MCP_MANAGER_TOKEN__`） | 老宿主 / 没有 `connection` 服务时使用 |

客户端先走首选通道；遇到 `401/403` 自动切到另一条并在后续请求里记住（只对幂等 GET 做任意失败重试，POST 只在 401/403 时重试，避免重复副作用）。

两条通道都拒绝非回环 Host：`curl http://127.0.0.1:<port>/api/mcp-hub/state`（不带宿主 cookie）返回 401。

### 市场

- 默认目录源：企查查 MCP 目录（`cdn.jsdelivr.net` 上的静态 `catalog.json`）
- **自助添加目录源**：面板里填任意 `https://…/catalog.json` 即可（GitHub raw、jsDelivr、内网静态服务都行），可多个源并存、可单独移除；重复地址会被拒绝并提示，内置源只能通过 `registryUrls` 覆盖、不能在面板里删除
- 条目支持 `${KEY}` 占位符：安装时就地填参数（如 `Authorization: Bearer ${QCC_TOKEN}`），不用手改 JSON
- 一键安装 → 落成受管连接并持久化；卸载会连受管记录与市场溯源一起清掉
- 目录拉不通时自动回落到本地缓存，离线也看得到列表

目录 JSON 兼容三种形态：`{connectors:[…]}` / `{items:[…]}` / 顶层数组。单个条目：

```json
{
  "id": "amap",
  "name": "高德地图",
  "vendor": "高德",
  "category": "地图出行",
  "tags": ["地图", "LBS"],
  "summary": "地理编码、路径规划、POI 检索",
  "homepage": "https://lbs.amap.com/",
  "auth": { "mode": "apikey" },
  "promptVariables": [{ "key": "AMAP_KEY", "label": "高德 Key", "required": true }],
  "servers": [
    {
      "serverKey": "main",
      "serverName": "amap",
      "transport": "streamable-http",
      "url": "https://mcp.amap.com/mcp?key=${AMAP_KEY}",
      "headers": { "Authorization": "Bearer ${AMAP_KEY}" }
    }
  ]
}
```

### 自定义接入

面板内表单直接加 `stdio`（command/args/env/cwd）或 `streamable-http`（url/headers），
或从其它客户端的配置里导入；写盘前统一走 `normalizeRecord` 校验。

## 左侧栏入口

```js
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
  name: 'sidebar.panellist', id: 'mcp-hub', order: 24,
  label: () => t('panel.label'), locale: NS,
}, HubIcon));                                   // 注册的是图标

ctx.slots.inject('main', () => ctx.slots.register({
  name: 'main', key: 'mcp-hub', locale: NS,      // key 与 panel id 一致
}, HubPage));                                    // 点开图标后渲染的页面
```

设置页里仍保留一个同名分区（`settings.section`），习惯从设置进也可以。

## 配置

```yaml
- insert:
    - id: mcp-hub
      name: 'dsh-mcp-depot'
      config:
        webApi: true              # 面板用的同源 HTTP API（见下）
        includeDescriptions: true # 工具清单是否带描述
        # registryUrls:           # 整体替换内置目录源
        #   - https://example.com/catalog.json
        # storePath: /abs/path/connections.json
        # prefsPath: /abs/path/prefs.json
        # credentialsPath: /abs/path/credentials.json
        # catalogPath: /abs/path/catalog-cache.json
        autoRefresh: true          # OAuth 令牌到期前自动续期（定时器 + 面板 + 调用工具前）
        domainLookup: true         # 按域名在线查归属（RDAP / WHOIS / 证书），打 owner: 标签
```

## 数据与安全

| 文件 | 内容 | 权限 |
| --- | --- | --- |
| `<DSH_HOME>/mcp-manager/connections-<profile>.json` | 受管连接（可能含 headers/env 凭据） | 0600，原子写 + `.bak` |
| `<DSH_HOME>/mcp-manager/prefs-<profile>.json` | 收藏 / 标签 / 备注 / 探针历史 / 市场溯源 / 目录源 | 0600 |
| `<DSH_HOME>/mcp-hub/credentials-<profile>.json` | 手动授权与 OAuth 凭据（含 refresh_token） | 目录 0700 / 文件 0600 |
| `<DSH_HOME>/mcp-hub/catalog-cache.json` | 目录缓存（不含凭据） | 0600 |

- Web API 只接受回环 Host、同源 Origin，并要求进程级随机 token（注入到页面）
- 列表与导出默认脱敏；`redact: false` 需显式指定
- 不读、不改 `cordis.patch.yml`：profile 行的持久化改动需要你导出 patch 自行落地

## 测试

```bash
npm test        # node --test test/*.test.mjs
```

目前覆盖：目录 JSON 的三种形态与条目归一、来源/传输/状态自动标签、市场溯源优先于受管来源、
偏好文件白名单与目录源去重、凭据归一化与注入、OAuth 完整授权码流程（本地 mock 授权服务器）、
凭据新鲜度判定、令牌自动续期的去重/退避、「启动扫描把过期令牌换新并重新注入连接」的端到端用例，
「服务可连但工具未注册时以探针实测工具数为准」「profile 静态行启动补注入凭据」「DNS 不可达分类」、
「续期带 resource/scope」「401 强制续期后重试」「注入后等运行配置生效再探测」三个时序用例，
以及域名归属的 RDAP / WHOIS / 证书 subject 解析、隐私占位与泛称过滤、「只有注册商时不冒充持有者」、
内置 TLD 表优先于慢速 bootstrap、查询结果缓存与失败不抛错、归属标签按公司分组。

## 安装

```bash
# npm（推荐）
dsh plugin --profile desktop add dsh-mcp-depot

# GitHub 源码
dsh plugin --profile desktop add github:xueliangGit/dsh-mcp-depot

# 本地目录（开发）
dsh plugin --profile desktop add /path/to/dsh-mcp-depot
```

或在 profile 的 `package.json` 里加 `"dsh-mcp-depot": "^0.7.0"`，
并把 `dsh-mcp-depot` 放进 `dsh.profile.bundles`。

### 版本要求

需要 **DSH 0.2.x**（`>=0.2.1-rc.1 <0.3.0-0`）。这个范围是硬性的：本插件用了
`ctx.loader.entries()`、`ctx.tools.register()`、`ctx.locale`、`ctx.slots` 等内部能力，
0.3.0 之后这些接口可能变化，届时需要升级本插件。

版本不匹配时 DSH 会在**安装阶段**就拒绝并提示，而不是装完再报错。

### 与其它 MCP 管理插件的关系

本插件的对话工具统一叫 `mcp_depot_*`（`mcp_depot_list`、`mcp_depot_probe`…），
**不与社区版 `gainaixiaobing/dsh-mcp-manager` 的 `mcp_manager_*` 撞名**，
两者可以同时安装（功能会重叠，但不会启动报错）。

官方版 `@deepseek-ai/dsh-mcp-manager` 只提供 `ctx.mcpManager` 服务、不注册对话工具，
与本插件也不冲突。

## 目录结构

```
lib/index.js       插件入口、业务编排、市场方法
lib/inventory.js   loader 条目 → 统一清单（origin / 自动标签）、标签分面计数
lib/apps.js        按域名 / 前缀归组、按标签分组
lib/domain-lookup.js 域名归属查询（RDAP / WHOIS / 证书 + 缓存）
lib/catalog.js     市场目录拉取、规范化、缓存
lib/registry-defaults.js 内置目录源
lib/prefs.js       收藏/标签/备注/探针历史/市场溯源/目录源
lib/store.js       受管连接存储
lib/provision.js   记录 → dsh-mcp-client 条目
lib/probe.js       MCP 握手探针
lib/oauth.js       OAuth 2.1 + PKCE（动态注册 / 刷新）
lib/refresh.js     令牌自动续期调度
lib/credentials.js 凭据新鲜度判定
lib/web.js         同源 HTTP API（含 market* 动作）
lib/tools.js       对话工具 mcp_depot_*
client.js          面板（React，无构建，window.__ModuleLoader__）
```

## License

MIT。上游 `dsh-mcp-manager` 版权归 gainaixiaobing 所有，见 `LICENSE`。