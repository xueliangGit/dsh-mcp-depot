# Changelog

本文件记录 `dsh-mcp-hub` 的变更。0.1.0 之前的历史请参见上游
[`dsh-mcp-manager` CHANGELOG](https://github.com/gainaixiaobing/dsh-mcp-manager)。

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
