/**
 * 内置目录源。
 *
 * 这些是「开箱即用」的公共 MCP 目录，格式与本插件兼容（见 lib/catalog.js 的
 * `normalizeCatalogEntry`）。用户可以在面板里增删自己的源，也可以用插件配置
 * `registryUrls` 整体替换掉这份默认值。
 *
 * 只放公开、可直接 GET 的静态 JSON 地址——不放需要登录的私有接口。
 */
export const DEFAULT_REGISTRY_URLS = Object.freeze([
  {
    id: 'qcc',
    label: '企查查 MCP 目录',
    url: 'https://cdn.jsdelivr.net/gh/duhu2000/dsh-mcp-connector-registry@main/catalog.json',
  },
]);