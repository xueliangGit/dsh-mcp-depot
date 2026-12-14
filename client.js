/**
 * dsh-mcp-depot —— Web UI 半区。
 *
 * 在左侧栏新增「MCP 中心」入口（sidebar.panellist + main），页面内两个 tab：
 *   清单：统一来源视图（自定义 / 面板新增 / 市场）+ 来源筛选 + 标签多选筛选；
 *   市场：可自助增删目录源，条目一键安装 / 卸载。
 *
 * 在 Harness 设置页新增「MCP 服务」分区：
 *   - 健康概览：状态计数、探针成功率、全部探测、自动探测开关；
 *   - 列表：来源/状态/传输/端点/工具数、收藏、标签、备注、探针历史色点；
 *   - 操作：启停开关、握手探针（延迟/工具数/错误）、编辑（含高级配置）、删除；
 *   - 工具中心：跨服务搜索工具目录，点开单个工具可看 JSON Schema 并试用；
 *   - 新增：表单接入 streamable-http / stdio；
 *   - 导入：粘贴 mcpServers JSON、扫描本机客户端配置、按扫描出的文件路径导入；
 *   - 导出：cordis.patch.yml 片段（受管/含 profile 行）/ mcpServers JSON / Markdown / diagnostics。
 *
 * 与 Host 半区的契约见 docs/v0.3-api.md（已冻结）：
 *   GET  /mcp-manager/api/state           → { ok, servers[], summary, prefs, ... }
 *   POST /mcp-manager/api/action {method} → { ok, result }
 * 请求头带 `x-mcp-manager-token`（宿主注入 window.__MCP_MANAGER_TOKEN__）。
 * 只 require('react')，其它依赖全部来自宿主主题变量；无构建步骤。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mcp-depot',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /**
     * DSH locale 服务是「扁平 key 查表」：`t('a.b')` 直接取 `dict['a.b']`，
     * 不会按 `.` 遍历嵌套对象。这里把嵌套字典压平，避免出现 `nav.label` 这种原始 key。
     */
    function flattenDictionary(input, prefix = '') {
      const out = {};
      for (const [key, value] of Object.entries(input ?? {})) {
        const full = prefix === '' ? key : `${prefix}.${key}`;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          Object.assign(out, flattenDictionary(value, full));
        } else {
          out[full] = String(value);
        }
      }
      return out;
    }

    const NS = 'mcp-manager';
    // 首选：宿主 connection 通道（页面自带鉴权 cookie，桌面端同样可用）；
    // 兜底：自带 x-mcp-manager-token 的 webServer 前缀路由（老宿主）。
    const API_STATE_SECURE = '/api/mcp-hub/state';
    const API_ACTION_SECURE = '/api/mcp-hub/action';
    const API_STATE = '/mcp-manager/api/state';
    const API_ACTION = '/mcp-manager/api/action';
    let apiMode = 'auto';
    const AUTO_REFRESH_MS = 15000;
    const STATUS_KEYS = ['connected', 'disabled', 'no-tools', 'failed', 'not-provisioned'];
    /** 详情区最多渲染多少字符（host 已按 64KB 截断，这里再兜一层防止 UI 卡顿）。 */
    const RESULT_PREVIEW_CHARS = 20000;
    /** 工具中心一次最多拉取多少条工具。 */
    const TOOL_CENTER_LIMIT = 200;
    /** 行内探针历史画几个色点。 */
    const HISTORY_DOTS = 8;
    /** 视图模式（按应用 / 平铺）的 localStorage 键。 */
    const VIEW_STORAGE_KEY = 'dsh-mcp-manager:view';
    /** 手动应用归类名长度上限（与 host prefs 限制一致）。 */
    const APP_NAME_LIMIT = 40;
    /** 高级配置的数值边界（与 host normalizeReconnect / maxInstructionBytes 对齐）。 */
    const RECONNECT_LIMITS = {
      initialDelayMs: [100, 60000],
      maxDelayMs: [100, 300000],
      maxAttempts: [1, 100],
    };
    const MAX_INSTRUCTION_BYTES = [1024, 1048576];

    const zh = {
      nav: { label: 'MCP 中心' },
      title: 'MCP 中心',
      subtitle: '自定义接入、面板新增与市场安装的 MCP 服务同表显示，按状态、来源与标签筛选；支持启停、探针、编辑、工具试用与导入导出。',
      refresh: '刷新',
      loading: '读取中…',
      empty: '当前没有匹配的 MCP 服务。',
      emptyFiltered: '没有符合当前筛选的服务。',
      errorApi: '管理 API 不可用，请确认 dsh-mcp-depot 已启用且 webApi 为 true。',
      reloadPage: '重新加载页面',
      column: { server: '服务', status: '状态', transport: '传输', tools: '工具', actions: '操作' },
      status: {
        connected: '已连接',
        disabled: '已停用',
        'no-tools': '无工具',
        failed: '加载失败',
        'not-provisioned': '未生效',
        probeFailed: '探测失败',
      },
      toolCountUnknown: '工具数未知',
      origin: { profile: '自定义', managed: '面板新增', market: '市场' },
      filter: {
        origin: '来源', status: '状态', all: '全部', tags: '标签',
        clear: '清除标签筛选', clearAll: '清除筛选', matched: '{count} 个匹配',
        noMatch: '当前没有「{label}」状态的服务',
        chipStatus: '状态：{value}',
        chipOrigin: '来源：{value}',
        chipTag: '#{value}',
        chipApp: '分组：{value}',
        chipQuery: '搜索“{value}”',
        tagHint: '标签之间是「与」：会同时带上所有已选标签。数字 = 在你当前筛选下再加上「{value}」之后还剩 {count} 个。',
        tagEmpty: '在当前筛选下，没有服务能同时满足「{value}」和已选标签。',
        tagHintSingle: '带「{value}」标签的服务有 {count} 个。点一下只选它，按住 Cmd/Ctrl 点可多选。',
        tagEmptySingle: '当前筛选下没有带「{value}」标签的服务。',
        tagMultiHint: '点标签 = 单选（点别的就换掉当前的，再点一次取消）；按住 Cmd/Ctrl 点 = 多选，多个标签之间取交集。',
        tagMultiActive: '多选 {count} · 取交集',
      },
      listHead: { server: '服务', status: '状态', actions: '操作' },
      rowDetail: { show: '详情', hide: '收起' },
      toolsLabel: '工具',
      tagsEmpty: '暂无自定义标签',
      noteEmpty: '暂无备注',
      auth: {
        title: '授权',
        configured: '已配置',
        notConfigured: '未配置授权',
        type: '类型',
        header: '请求头',
        name: '变量名',
        scheme: '前缀',
        value: '凭据',
        valuePlaceholder: '粘贴 token / key',
        presetBearer: 'Bearer Token',
        presetApiKey: 'API Key 头',
        presetEnv: '环境变量（stdio）',
        save: '保存并应用',
        saving: '应用中…',
        clear: '清除',
        cleared: '已清除授权',
        savedPersisted: '已保存并应用（持久，重启仍生效）',
        savedRuntime: '已应用（仅本次运行；profile 静态行重启后失效，需写回 patch）',
        needValue: '请先粘贴凭据',
        failed: '授权失败',
        hint: '凭据只保存在本机 0600 文件，不会写进 connections 记录或导出片段。',
        hintProfile: '该服务由 profile 静态定义：授权只在本次运行生效，重启后需重新配置。',
        inlineHint: '声明态配置里已有敏感字段（{keys}），保存后会覆盖本次运行的值。',
        oauthTitle: '一键授权',
        oauthHint: '点按钮会打开浏览器，在服务商页面同意后自动回来，不需要手工粘贴 token。',
        oauthStart: '一键授权（浏览器）',
        oauthRestart: '重新授权（浏览器）',
        oauthStarting: '正在打开…',
        oauthWaiting: '已打开浏览器，请完成授权后回到这里…',
        oauthReopen: '重新打开授权页',
        oauthCancel: '取消',
        oauthDone: '授权成功，已自动应用。',
        oauthFailed: '授权失败',
        oauthCancelled: '已取消授权',
        oauthExpires: '有效期至',
        expiredShort: '已过期',
        renewing: '令牌快到期了，正在自动续期…',
        renewingExpired: '令牌已过期，正在自动续期…',
        renewFailed: '自动续期失败：{error}。点「重新授权」，或手动粘贴一个新令牌。',
        expiredNoRefresh: '令牌已过期，而且这条凭据没有 refresh_token，无法自动续期；请点「重新授权」或手动粘贴新令牌。',
        expiringSoon: '令牌即将到期，进入续期窗口后会自动换新。',
        oauthUnsupported: '当前服务不是 HTTP 服务，不支持浏览器授权，请手动填写。',
        manual: '手动填写 token',
        rejected: '服务端拒绝了当前凭据（401 / invalid_token）：多半是 token 受众/scope 不对或已失效，点「重新授权」再试一次。',
        rejectedMissing: '服务端返回 401：这个服务需要授权。点上方「一键授权（浏览器）」或「手动填写 token」配置一次即可。',
        scopeMismatch: '授权服务器签发的是 scope={granted}，而该服务要求 scope={required}——重签无法改变这一点，需要服务端放行，或用下方「手动填写 token」粘贴一个带该 scope 的令牌。',
        oauthHintBlocked: '重签仍会拿到同样的 scope，除非服务端调整授权配置。',
        syncing: '授权已应用，正在重连并拉取工具…',
        syncSlow: '授权已应用。工具清单还在同步，稍后会自动刷新；仍为空就点一次「探针」看看。',
        oauthHintConfigured: '当前凭据可正常使用；若被吊销或权限不足，重新走一次浏览器授权即可。',
        oauthHintRejected: '上次探测被服务端拒绝（401），当前凭据不可用：点上面的按钮重新授权。刚续期仍被拒的话，是授权服务器签发的受众/scope 不对。',
      },
      tagHint: { category: '分类', vendor: '厂商', domain: '域名', owner: '归属' },
      panel: { label: 'MCP 中心', title: 'MCP 中心' },
      tabs: { list: '清单', market: '市场', sources: '目录源' },
      market: {
        title: 'MCP 市场',
        subtitle: '从公开目录一键安装；装好的服务会和自定义接入的出现在同一张清单里，用小标签区分来源。',
        refresh: '刷新目录',
        refreshing: '拉取中…',
        search: '搜索市场条目…',
        install: '安装',
        installing: '安装中…',
        installed: '已安装',
        uninstall: '卸载',
        empty: '没有匹配的市场条目。',
        noSources: '还没有可用的目录源。',
        fromCache: '（使用本地缓存）',
        needsAuth: '需要授权',
        needsVars: '需要填写参数',
        variables: '安装参数',
        variablePlaceholder: '请输入 {key}',
        installOk: '已安装 {name}',
        installFailed: '安装失败：{message}',
        uninstallOk: '已卸载 {name}',
        version: '版本 {version}',
        homepage: '主页',
        sourcesTitle: '目录源',
        sourcesHint: '可添加任意返回兼容 JSON 的静态地址（GitHub raw / jsDelivr / 内网静态服务）。',
        addSource: '添加目录源',
        addSourceUrl: '目录 JSON 地址（http/https）',
        addSourceLabel: '显示名（可选）',
        removeSource: '移除',
        sourceCount: '{count} 个条目',
        sourceFailed: '拉取失败：{message}',
        noEntries: '该目录暂无条目',
      },
      duplicate: '同名',
      duplicateHint: '该服务被多个条目重复声明（profile 静态行 + 受管记录），共享同一工具命名空间；启停请以条目 id/来源区分。',
      summary: '{total} 个条目 · 唯一服务 {unique} 个 · 受管 {managed} 条 · {enabled} 启用 / {connected} 已连接 / {disabled} 停用 · 工具 {tools} 个',
      toolCount: '{count} 个工具',
      showTools: '查看工具',
      hideTools: '收起工具',
      noTools: '没有已注册的工具（可能连接失败或服务本身不提供工具）',
      probe: '探针',
      probing: '探测中…',
      edit: '编辑',
      remove: '删除',
      confirmRemove: '确认删除',
      cancel: '取消',
      save: '保存',
      saving: '保存中…',
      add: '新增',
      import: '导入',
      export: '导出',
      close: '关闭',
      searchPlaceholder: '搜索服务名 / 端点 / 传输…',
      allStatuses: '全部状态',
      toggleOn: '启用',
      toggleOff: '停用',
      runtimeOnly: 'profile 静态行：启停/编辑只对本次运行生效，重启恢复；持久化请导出 patch。',
      storePath: '受管存储：{path}',
      prefsPath: '偏好存储：{path}',
      storeError: '受管存储读取失败：{message}',
      prefsError: '偏好存储读取失败：{message}',
      provisionFailures: '有 {count} 条受管记录未生效：',
      toggleFailed: '操作失败：{message}',
      probeOk: '{latency}ms · {count} 个工具',
      toolsNotRegistered: '工具未注册',
      toolsNotRegisteredHint: '服务本身连通并提供了 {count} 个工具，但这些工具没有注册进全局工具表，模型暂时不能直接调用。',
      copyDiagnostics: '复制诊断',
      probeFailed: '探测失败：{message}',
      probeStderr: 'stderr（已脱敏）',
      pin: { pin: '收藏', unpin: '取消收藏' },
      tags: { label: '标签', edit: '编辑标签', add: '添加标签', placeholder: '标签，用逗号分隔', save: '保存标签', untagged: '未分组' },
      note: { add: '添加备注', edit: '编辑备注', placeholder: '备注（只存本地偏好文件）', save: '保存备注', label: '备注' },
      history: { label: '最近探测', ok: '成功', fail: '失败', none: '暂无探针历史' },
      view: { apps: '按域名', tags: '按标签', flat: '平铺', label: '视图' },
      apps: {
        filterLabel: '分组',
        filterAll: '全部分组',
        independent: '独立服务',
        services: '{count} 个服务',
        healthSummary: '{connected} 已连接 · {failed} 失败 · {disabled} 停用',
        rename: '重命名',
        restore: '恢复自动识别',
        renamePlaceholder: '分组名称（默认是域名）',
        registrarHint: '域名注册商：{name}',
        save: '保存',
        cancel: '取消',
        renamed: '已重命名为 {name}',
        restored: '已恢复自动识别',
        renameFailed: '分组重命名失败：{message}',
        appSaveFailed: '分组保存失败：{message}',
        manual: '手动归类',
        badgeTitle: '分组：{name}',
        empty: '当前筛选下没有可显示的 MCP 服务。',
      },
      health: {
        statusLabel: '状态',
        successRate: '近期探针成功 {ok}/{total}（{pct}%）',
        noHistory: '还没有探针历史；可点「全部探测」生成。',
        probeAll: '全部探测',
        probingCount: '已探测 {done}/{total}',
        probeAllDone: '已探测 {done}/{total}，成功 {ok} 个',
        probeAllFailed: '批量探测失败：{message}',
        autoProbe: '自动探测',
        autoProbeHint: '打开面板时自动探测已启用服务',
        autoProbeFailed: '自动探测设置失败：{message}',
      },
      doctor: {
        run: '体检',
        title: '体检报告',
        rerun: '重新体检',
        copy: '复制报告',
        copied: '已复制',
        checking: '体检中…',
        failed: '体检失败：{message}',
        summary: '{error} 错误 · {warn} 警告 · {info} 提示 · 扫描 {servers} 个服务',
        clean: '没有发现问题，当前配置看起来是健康的。',
        emptyFilter: '当前筛选下没有条目。',
        fix: '建议：{fix}',
        filterAll: '全部',
        locate: '查看服务',
        severity: { error: '错误', warn: '警告', info: '提示' },
        hint: '体检只做静态检查（不联网、不改配置）：能在握手前发现缺环境变量、命令不在 PATH、同名冲突这类问题。结果是你点开面板那一刻的快照，改过配置请重新体检；真实连通性用「探针」。',
      },
      tokens: {
        title: '工具占用（估算）',
        summary: '工具 schema 约 {total} tokens（估算，{count} 个工具 · 平均 {avg}/工具）',
        chip: '~{total} tok',
        note: '口径：工具名 + 描述 + 参数 schema；CJK 按 1 token/字、其余 3.5 字符/token 估算（±20%），只用于横向比较。',
        empty: '当前没有注册的 MCP 工具。',
      },
      notice: {
        serverAdded: '已接入 {name}',
        serverUpdated: '已更新 {name}',
        serverRemoved: '已移除 {name}',
        removeFailed: '移除失败：{message}',
        pinFailed: '收藏失败：{message}',
        tagsFailed: '标签保存失败：{message}',
        noteFailed: '备注保存失败：{message}',
        probeFailed: '探测失败：{message}',
      },
      form: {
        addTitle: '接入新的 MCP 服务',
        editTitle: '编辑 MCP 服务：{name}',
        serverName: '服务名（工具命名空间）',
        serverNameHint: '1-32 位字母/数字/下划线/连字符；会成为 mcp__<serverName>__<tool>。',
        transport: '传输方式',
        url: 'MCP 端点 URL',
        urlMaskedHint: 'URL 里含凭据，已掩码；留空表示保持原值。',
        headers: '请求头 JSON（可选；留空保持现有）',
        headersHint: '例如 {"Authorization": "Bearer ..."}；凭据只写入受管存储，不会回显。',
        command: '可执行文件',
        args: '参数 JSON 数组（可选）',
        env: '环境变量 JSON（可选；留空保持现有）',
        envHint: '例如 {"API_KEY": "..."}；凭据只写入受管存储，不会回显。',
        cwd: '工作目录（可选）',
        timeout: '工具调用超时（毫秒）',
        app: '应用归类',
        appHint: '留空表示自动识别（当前识别为 {name}）',
        appPlaceholder: '留空 = 自动识别',
        enabled: '保存后立即启用',
        existingSecrets: '已有凭据字段：{keys}（留空表示保持不变）',
        clearHeaders: '清空现有请求头',
        clearEnv: '清空现有环境变量',
        noExistingSecrets: '当前没有凭据字段',
        invalidJson: 'JSON 解析失败：{message}',
        saveFailed: '保存失败：{message}',
      },
      advanced: {
        title: '高级配置',
        reconnectEnabled: '启用自动重连',
        initialDelayMs: '初始重连延迟（毫秒）',
        maxDelayMs: '最大重连延迟（毫秒）',
        maxAttempts: '最大重试次数',
        failOnStartupError: '启动失败时标记失败',
        maxInstructionBytes: '指令字节上限',
        hint: '高级字段会写入 MCP 客户端条目配置；不确定时保持默认。',
      },
      importer: {
        title: '导入 MCP 配置',
        pasteLabel: '粘贴 mcpServers JSON',
        pasteHint: '支持 {"mcpServers": {...}}、{"servers": {...}}、直接映射或数组。',
        fileLabel: '从本机配置路径导入',
        fileHint: '只接受「扫描本机配置」结果里出现的文件路径。',
        filePlaceholder: '/Users/you/.cursor/mcp.json',
        scan: '扫描本机配置',
        scanning: '扫描中…',
        noScan: '还没有扫描结果',
        sources: '发现 {count} 个配置文件',
        useSource: '填入此路径',
        candidates: '可导入条目',
        selected: '已选 {count} 个',
        previewTitle: '预览结果',
        conflict: '已存在',
        preview: '预览',
        confirm: '确认导入',
        importing: '导入中…',
        result: '已导入 {count} 个，失败 {failed} 个',
        previewResult: '预览到 {count} 个可导入条目',
        onConflict: '同名冲突：',
        conflictSkip: '跳过',
        conflictOverwrite: '覆盖受管记录',
        conflictRename: '自动改名（-2/-3…）',
        importEnabled: '导入后启用',
        needSource: '请粘贴 JSON、填入扫描到的文件路径，或勾选扫描结果中的条目。',
        scanFailed: '扫描失败：{message}',
        importFailed: '导入失败：{message}',
        previewFailed: '预览失败：{message}',
        errors: '失败/跳过：',
      },
      exporter: {
        title: '导出配置',
        patch: 'patch（cordis.patch.yml）',
        json: 'mcpServers JSON',
        markdown: 'Markdown 清单',
        diagnostics: 'diagnostics（排障报告）',
        snippet: '接入片段',
        snippetTarget: '目标客户端',
        snippetHint: '片段默认脱敏：凭据会变成 ${ENV} 占位符，粘贴到别的客户端后请补回真实值。',
        scope: '导出范围（patch）',
        scopeManaged: '仅受管（默认）',
        scopeAll: '含 profile 行',
        scopeHint: 'patch 默认只导出受管记录；含 profile 行会生成覆盖式 patch，不要直接 insert。',
        download: '下载文件',
        copy: '复制',
        copied: '已复制',
        warnings: '提示：',
        failed: '导出失败：{message}',
      },
      tools: {
        center: '工具中心',
        searchPlaceholder: '搜索工具名 / 服务名 / 描述…',
        search: '搜索',
        refresh: '刷新目录',
        total: '共 {total} 个工具，返回 {returned} 个',
        truncated: '（已截断，仅显示前 {returned} 个，请用关键词收窄）',
        empty: '没有匹配的工具。',
        loading: '加载工具目录…',
        loadFailed: '加载工具目录失败：{message}',
        clickHint: '点击工具可查看参数并试用',
        count: '{count} 个工具',
      },
      drawer: {
        title: '试用工具：{tool}',
        close: '关闭',
        loading: '读取工具定义…',
        loadFailed: '读取工具定义失败：{message}',
        description: '描述',
        schema: '参数 Schema（JSON）',
        showSchema: '展开 Schema',
        hideSchema: '收起 Schema',
        arguments: '调用参数（JSON）',
        sample: '用示例参数',
        invalidJson: '参数不是合法 JSON：{message}',
        argsObject: '参数必须是 JSON 对象',
        dryRun: '预览（dryRun）',
        execute: '执行',
        confirmExecute: '确认执行（可能产生副作用）',
        cancelConfirm: '取消',
        confirmHint: '该操作会真实调用 MCP 工具，可能修改数据或产生外部副作用。请确认参数无误。',
        running: '调用中…',
        result: '调用结果',
        resultOk: '成功 · {duration}ms',
        resultError: '失败 · {message}',
        code: '错误码：{code}',
        truncated: '结果已截断（host 或界面预览上限），可复制完整文本再查看。',
        copy: '复制结果',
        copied: '已复制',
        copyFailed: '复制失败：{message}',
        noResult: '还没有调用结果。',
        dryRunDone: 'dryRun 预览通过（未真实执行）。',
        emptyText: '（无文本输出）',
        server: '服务',
        tool: '工具',
      },
    };

    const en = {
      nav: { label: 'MCP Hub' },
      title: 'MCP Hub',
      subtitle: 'Hand-configured, panel-added and market-installed MCP servers in one list, filtered by status, source and tags; enable/disable, probe, edit, try tools, import and export.',
      refresh: 'Refresh',
      loading: 'Loading…',
      empty: 'No matching MCP server.',
      emptyFiltered: 'No servers match the current filters.',
      errorApi: 'Management API unavailable. Check that dsh-mcp-depot is enabled and webApi is true.',
      reloadPage: 'Reload page',
      column: { server: 'Server', status: 'Status', transport: 'Transport', tools: 'Tools', actions: 'Actions' },
      status: {
        connected: 'Connected',
        disabled: 'Disabled',
        'no-tools': 'No tools',
        failed: 'Failed',
        'not-provisioned': 'Not provisioned',
        probeFailed: 'Probe failed',
      },
      toolCountUnknown: 'tool count unknown',
      origin: { profile: 'custom', managed: 'panel', market: 'market' },
      filter: {
        origin: 'Source', status: 'Status', all: 'All', tags: 'Tags',
        clear: 'Clear tag filters', clearAll: 'Clear filters', matched: '{count} matched',
        noMatch: 'No servers with status “{label}”',
        chipStatus: 'Status: {value}',
        chipOrigin: 'Source: {value}',
        chipTag: '#{value}',
        chipApp: 'App: {value}',
        chipQuery: 'Search “{value}”',
        tagHint: 'Tags combine with AND — every selected tag must match. The number is how many servers remain if you also add “{value}”.',
        tagEmpty: 'Under the current filters, no server has both “{value}” and the tags you already picked.',
        tagHintSingle: '{count} servers carry the “{value}” tag. Click to select only it; Cmd/Ctrl-click to select several.',
        tagEmptySingle: 'No server under the current filters carries the “{value}” tag.',
        tagMultiHint: 'Click a tag = select only it (click another to swap, click it again to clear); Cmd/Ctrl-click = select several, combined with AND.',
        tagMultiActive: '{count} tags · AND',
      },
      listHead: { server: 'Server', status: 'Status', actions: 'Actions' },
      rowDetail: { show: 'Details', hide: 'Hide' },
      toolsLabel: 'Tools',
      tagsEmpty: 'No custom tags',
      noteEmpty: 'No note',
      auth: {
        title: 'Auth',
        configured: 'Configured',
        notConfigured: 'Not configured',
        type: 'Type',
        header: 'Header',
        name: 'Env var',
        scheme: 'Prefix',
        value: 'Credential',
        valuePlaceholder: 'Paste token / key',
        presetBearer: 'Bearer token',
        presetApiKey: 'API key header',
        presetEnv: 'Env var (stdio)',
        save: 'Save & apply',
        saving: 'Applying…',
        clear: 'Clear',
        cleared: 'Authorization cleared',
        savedPersisted: 'Saved and applied (persists across restarts)',
        savedRuntime: 'Applied (this run only; profile rows reset on restart — write it back to the patch)',
        needValue: 'Paste a credential first',
        failed: 'Authorization failed',
        hint: 'Stored only in a local 0600 file — never in connections records or exported snippets.',
        hintProfile: 'This server is declared in the profile: authorization applies to this run only.',
        inlineHint: 'The declared config already carries sensitive fields ({keys}); saving overrides them for this run.',
        oauthTitle: 'One-click authorization',
        oauthHint: 'Opens your browser and comes back here automatically once you approve — no copy-paste needed.',
        oauthStart: 'Authorize in browser',
        oauthRestart: 'Re-authorize in browser',
        oauthStarting: 'Opening…',
        oauthWaiting: 'Browser opened — finish the consent, then come back here…',
        oauthReopen: 'Reopen authorization page',
        oauthCancel: 'Cancel',
        oauthDone: 'Authorized and applied.',
        oauthFailed: 'Authorization failed',
        oauthCancelled: 'Authorization cancelled',
        oauthExpires: 'Expires',
        expiredShort: 'expired',
        renewing: 'Token is about to expire — renewing automatically…',
        renewingExpired: 'Token expired — renewing automatically…',
        renewFailed: 'Auto-renew failed: {error}. Re-authorize, or paste a new token manually.',
        expiredNoRefresh: 'Token expired and this credential has no refresh_token, so it cannot renew automatically. Re-authorize or paste a new token.',
        expiringSoon: 'Token expires soon; it will be renewed automatically.',
        oauthUnsupported: 'This server is not HTTP-based, so browser authorization is unavailable — paste a token manually.',
        manual: 'Paste a token manually',
        rejected: 'The server rejected this credential (401 / invalid_token) — usually a wrong token audience/scope or a revoked token. Try “Re-authorize”.',
        rejectedMissing: 'The server returned 401: this service needs authorization. Use “Authorize in browser” or paste a token manually.',
        scopeMismatch: 'The authorization server issued scope={granted}, but this server requires scope={required}. Re-authorizing cannot fix that — the server side must allow it, or paste a token with the right scope via “Paste a token manually”.',
        oauthHintBlocked: 'Re-authorizing returns the same scope until the server changes its authorization config.',
        syncing: 'Credential applied — reconnecting and fetching tools…',
        syncSlow: 'Credential applied. The tool list is still syncing; it will refresh shortly. If it stays empty, run “Probe”.',
        oauthHintConfigured: 'This credential works. If it is revoked or lacks scope, just authorize again in the browser.',
        oauthHintRejected: 'The last probe was rejected (401), so this credential is not usable — re-authorize above. If a just-renewed token is still rejected, the issued audience/scope is wrong.',
      },
      tagHint: { category: 'Category', vendor: 'Vendor', domain: 'Domain', owner: 'Owner' },
      panel: { label: 'MCP Hub', title: 'MCP Hub' },
      tabs: { list: 'Servers', market: 'Market', sources: 'Sources' },
      market: {
        title: 'MCP market',
        subtitle: 'Install from public catalogs in one click; installed servers show up in the same list as hand-configured ones, with a source badge.',
        refresh: 'Refresh catalog',
        refreshing: 'Fetching…',
        search: 'Search the market…',
        install: 'Install',
        installing: 'Installing…',
        installed: 'Installed',
        uninstall: 'Uninstall',
        empty: 'No matching market entry.',
        noSources: 'No catalog source available yet.',
        fromCache: '(served from local cache)',
        needsAuth: 'Needs auth',
        needsVars: 'Needs parameters',
        variables: 'Install parameters',
        variablePlaceholder: 'Enter {key}',
        installOk: 'Installed {name}',
        installFailed: 'Install failed: {message}',
        uninstallOk: 'Uninstalled {name}',
        version: 'Version {version}',
        homepage: 'Homepage',
        sourcesTitle: 'Catalog sources',
        sourcesHint: 'Add any static URL returning compatible JSON (GitHub raw / jsDelivr / intranet static).',
        addSource: 'Add source',
        addSourceUrl: 'Catalog JSON URL (http/https)',
        addSourceLabel: 'Display name (optional)',
        removeSource: 'Remove',
        sourceCount: '{count} entries',
        sourceFailed: 'Fetch failed: {message}',
        noEntries: 'This catalog has no entries',
      },
      duplicate: 'duplicate',
      duplicateHint: 'This server is declared by multiple entries sharing one tool namespace; use the entry id/source to tell them apart.',
      summary: '{total} entries · {unique} unique servers · {managed} managed · {enabled} enabled / {connected} connected / {disabled} disabled · {tools} tools',
      toolCount: '{count} tools',
      showTools: 'Show tools',
      hideTools: 'Hide tools',
      noTools: 'No tool is registered (connection may have failed, or the server exposes none)',
      probe: 'Probe',
      probing: 'Probing…',
      edit: 'Edit',
      remove: 'Remove',
      confirmRemove: 'Confirm remove',
      cancel: 'Cancel',
      save: 'Save',
      saving: 'Saving…',
      add: 'Add',
      import: 'Import',
      export: 'Export',
      close: 'Close',
      searchPlaceholder: 'Search name / endpoint / transport…',
      allStatuses: 'All statuses',
      toggleOn: 'Enable',
      toggleOff: 'Disable',
      runtimeOnly: 'Profile-declared rows: enable/edit only affects this run; export a patch to persist.',
      storePath: 'Managed store: {path}',
      prefsPath: 'Prefs store: {path}',
      storeError: 'Managed store failed to load: {message}',
      prefsError: 'Prefs store failed to load: {message}',
      provisionFailures: '{count} managed record(s) not provisioned:',
      toggleFailed: 'Action failed: {message}',
      probeOk: '{latency}ms · {count} tools',
      toolsNotRegistered: 'tools not registered',
      toolsNotRegisteredHint: 'The server is reachable and exposes {count} tool(s), but they are not registered in the global tool table, so the model cannot call them yet.',
      copyDiagnostics: 'Copy diagnostics',
      probeFailed: 'Probe failed: {message}',
      probeStderr: 'stderr (sanitized)',
      pin: { pin: 'Pin', unpin: 'Unpin' },
      tags: { label: 'Tags', edit: 'Edit tags', add: 'Add tag', placeholder: 'Tags, comma separated', save: 'Save tags', untagged: 'Untagged' },
      note: { add: 'Add note', edit: 'Edit note', placeholder: 'Note (local prefs only)', save: 'Save note', label: 'Note' },
      history: { label: 'Recent probes', ok: 'ok', fail: 'fail', none: 'No probe history yet' },
      view: { apps: 'By domain', tags: 'By tag', flat: 'Flat', label: 'View' },
      apps: {
        filterLabel: 'Group',
        filterAll: 'All groups',
        independent: 'Standalone servers',
        services: '{count} servers',
        healthSummary: '{connected} connected · {failed} failed · {disabled} disabled',
        rename: 'Rename',
        restore: 'Restore auto',
        renamePlaceholder: 'Group name (defaults to domain)',
        registrarHint: 'Domain registrar: {name}',
        save: 'Save',
        cancel: 'Cancel',
        renamed: 'Renamed to {name}',
        restored: 'Restored automatic grouping',
        renameFailed: 'Renaming the group failed: {message}',
        appSaveFailed: 'Saving the group failed: {message}',
        manual: 'Manual',
        badgeTitle: 'Group: {name}',
        empty: 'No MCP server matches the current filters.',
      },
      health: {
        statusLabel: 'Status',
        successRate: 'Recent probes ok {ok}/{total} ({pct}%)',
        noHistory: 'No probe history yet; run "Probe all" to build one.',
        probeAll: 'Probe all',
        probingCount: 'Probed {done}/{total}',
        probeAllDone: 'Probed {done}/{total}, {ok} ok',
        probeAllFailed: 'Batch probe failed: {message}',
        autoProbe: 'Auto probe',
        autoProbeHint: 'Probe enabled servers when this panel opens',
        autoProbeFailed: 'Failed to update auto-probe: {message}',
      },
      doctor: {
        run: 'Checkup',
        title: 'Checkup report',
        rerun: 'Run again',
        copy: 'Copy report',
        copied: 'Copied',
        checking: 'Checking…',
        failed: 'Checkup failed: {message}',
        summary: '{error} errors · {warn} warnings · {info} notes · {servers} servers scanned',
        clean: 'No problems found — the current configuration looks healthy.',
        emptyFilter: 'Nothing matches this filter.',
        fix: 'Fix: {fix}',
        filterAll: 'All',
        locate: 'Show server',
        severity: { error: 'Error', warn: 'Warning', info: 'Note' },
        hint: 'The checkup is static only (no network, no config changes): it catches missing env vars, commands not on PATH and duplicate names before a handshake. The report is a snapshot taken when you open it — run it again after edits. Use "Probe" for real connectivity.',
      },
      tokens: {
        title: 'Tool footprint (estimate)',
        summary: '~{total} tokens of tool schemas (estimated; {count} tools · ~{avg}/tool)',
        chip: '~{total} tok',
        note: 'Basis: tool name + description + parameter schema; CJK counted as 1 token/char, the rest at 3.5 chars/token (±20%). Compare only, not a billing estimate.',
        empty: 'No MCP tool is registered right now.',
      },
      notice: {
        serverAdded: 'Added {name}',
        serverUpdated: 'Updated {name}',
        serverRemoved: 'Removed {name}',
        removeFailed: 'Remove failed: {message}',
        pinFailed: 'Pin failed: {message}',
        tagsFailed: 'Saving tags failed: {message}',
        noteFailed: 'Saving note failed: {message}',
        probeFailed: 'Probe failed: {message}',
      },
      form: {
        addTitle: 'Add an MCP server',
        editTitle: 'Edit MCP server: {name}',
        serverName: 'Server name (tool namespace)',
        serverNameHint: '1-32 letters/digits/_/-; becomes mcp__<serverName>__<tool>.',
        transport: 'Transport',
        url: 'MCP endpoint URL',
        urlMaskedHint: 'The URL contains credentials and is masked; leave empty to keep the current value.',
        headers: 'Headers JSON (optional; leave empty to keep current)',
        headersHint: 'e.g. {"Authorization": "Bearer ..."}; credentials only go to the managed store and are never echoed back.',
        command: 'Command',
        args: 'Args JSON array (optional)',
        env: 'Env JSON (optional; leave empty to keep current)',
        envHint: 'e.g. {"API_KEY": "..."}; credentials only go to the managed store and are never echoed back.',
        cwd: 'Working directory (optional)',
        timeout: 'Tool call timeout (ms)',
        app: 'App grouping',
        appHint: 'Leave empty for automatic detection (currently: {name})',
        appPlaceholder: 'Empty = auto',
        enabled: 'Enable after save',
        existingSecrets: 'Existing credential fields: {keys} (leave empty to keep)',
        clearHeaders: 'Clear current headers',
        clearEnv: 'Clear current env',
        noExistingSecrets: 'No credential fields yet',
        invalidJson: 'Invalid JSON: {message}',
        saveFailed: 'Save failed: {message}',
      },
      advanced: {
        title: 'Advanced',
        reconnectEnabled: 'Enable auto-reconnect',
        initialDelayMs: 'Initial reconnect delay (ms)',
        maxDelayMs: 'Max reconnect delay (ms)',
        maxAttempts: 'Max reconnect attempts',
        failOnStartupError: 'Mark as failed on startup error',
        maxInstructionBytes: 'Max instruction bytes',
        hint: 'Advanced fields are written into the MCP client entry config; keep defaults if unsure.',
      },
      importer: {
        title: 'Import MCP configuration',
        pasteLabel: 'Paste mcpServers JSON',
        pasteHint: 'Supports {"mcpServers": {...}}, {"servers": {...}}, a raw map or an array.',
        fileLabel: 'Import from a local config path',
        fileHint: 'Only paths that appeared in "Scan local clients" results are expected.',
        filePlaceholder: '/Users/you/.cursor/mcp.json',
        scan: 'Scan local clients',
        scanning: 'Scanning…',
        noScan: 'No scan result yet',
        sources: '{count} config file(s) found',
        useSource: 'Use this path',
        candidates: 'Importable entries',
        selected: '{count} selected',
        previewTitle: 'Preview result',
        conflict: 'exists',
        preview: 'Preview',
        confirm: 'Import',
        importing: 'Importing…',
        result: 'Imported {count}, failed {failed}',
        previewResult: 'Previewed {count} entries',
        onConflict: 'On conflict:',
        conflictSkip: 'Skip',
        conflictOverwrite: 'Overwrite managed',
        conflictRename: 'Rename (-2/-3…)',
        importEnabled: 'Enable after import',
        needSource: 'Paste JSON, enter a scanned file path, or select entries from scan results.',
        scanFailed: 'Scan failed: {message}',
        importFailed: 'Import failed: {message}',
        previewFailed: 'Preview failed: {message}',
        errors: 'Failed / skipped:',
      },
      exporter: {
        title: 'Export configuration',
        patch: 'patch (cordis.patch.yml)',
        json: 'mcpServers JSON',
        markdown: 'Markdown inventory',
        diagnostics: 'diagnostics (troubleshooting report)',
        snippet: 'Client snippet',
        snippetTarget: 'Target client',
        snippetHint: 'Snippets are redacted by default: credentials become ${ENV} placeholders — fill in the real values in the other client.',
        scope: 'Patch scope',
        scopeManaged: 'Managed only (default)',
        scopeAll: 'Include profile rows',
        scopeHint: 'patch exports managed records by default; including profile rows produces an overwrite-style patch — do not insert it directly.',
        download: 'Download',
        copy: 'Copy',
        copied: 'Copied',
        warnings: 'Notes:',
        failed: 'Export failed: {message}',
      },
      tools: {
        center: 'Tool center',
        searchPlaceholder: 'Search tool / server / description…',
        search: 'Search',
        refresh: 'Refresh catalog',
        total: '{total} tools total, {returned} returned',
        truncated: '(truncated to first {returned}; narrow with a keyword)',
        empty: 'No matching tool.',
        loading: 'Loading tool catalog…',
        loadFailed: 'Loading tool catalog failed: {message}',
        clickHint: 'Click a tool to inspect its schema and try it',
        count: '{count} tools',
      },
      drawer: {
        title: 'Try tool: {tool}',
        close: 'Close',
        loading: 'Loading tool definition…',
        loadFailed: 'Loading tool definition failed: {message}',
        description: 'Description',
        schema: 'Parameter schema (JSON)',
        showSchema: 'Show schema',
        hideSchema: 'Hide schema',
        arguments: 'Arguments (JSON)',
        sample: 'Use sample arguments',
        invalidJson: 'Arguments are not valid JSON: {message}',
        argsObject: 'Arguments must be a JSON object',
        dryRun: 'Preview (dryRun)',
        execute: 'Execute',
        confirmExecute: 'Confirm execute (may have side effects)',
        cancelConfirm: 'Cancel',
        confirmHint: 'This really invokes the MCP tool and may mutate data or cause external side effects. Double-check the arguments.',
        running: 'Calling…',
        result: 'Result',
        resultOk: 'OK · {duration}ms',
        resultError: 'Failed · {message}',
        code: 'Code: {code}',
        truncated: 'Result truncated (host or UI preview limit); copy the text for the full payload.',
        copy: 'Copy result',
        copied: 'Copied',
        copyFailed: 'Copy failed: {message}',
        noResult: 'No invocation result yet.',
        dryRunDone: 'dryRun preview passed (nothing was executed).',
        emptyText: '(no text output)',
        server: 'Server',
        tool: 'Tool',
      },
    };

    const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

    /**
     * 设计令牌：只使用宿主主题变量（--dsw-alias-*），旧版 token 名（bg-l2 / status-success）
     * 在 v0.2.x 主题里已不存在，会退化成写死的灰度，这正是面板看起来「脏、糙」的主要原因。
     */
    const styles = {
      // ── 容器 ──────────────────────────────────────────────────
      root: {
        display: 'flex', flexDirection: 'column', gap: '14px', width: '100%', maxWidth: '1320px',
        color: 'var(--dsw-alias-label-primary)', fontSize: '13.5px', lineHeight: '21px',
        letterSpacing: '0', WebkitFontSmoothing: 'antialiased',
      },
      // ── 页头 ──────────────────────────────────────────────────
      pageHeader: { display: 'flex', alignItems: 'center', gap: '12px', padding: '2px 0 0' },
      pageTitleWrap: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: '0', flex: '1 1 auto' },
      pageActions: { display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' },
      brandMark: {
        width: '34px', height: '34px', flex: '0 0 auto', borderRadius: '12px', display: 'grid', placeItems: 'center',
        background: 'color-mix(in srgb, var(--mcpmm-brand) 13%, transparent)', color: 'var(--mcpmm-brand)',
      },
      header: { display: 'flex', alignItems: 'flex-start', gap: '12px' },
      headerMain: { display: 'flex', alignItems: 'center', gap: '12px', flex: '1 1 auto', minWidth: '0' },
      headerText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' },
      headerActions: { display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' },
      title: { fontSize: '18px', lineHeight: '26px', fontWeight: '650', letterSpacing: '-.012em' },
      subtitle: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-text-2)', fontWeight: '400' },
      sectionHead: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: '0' },
      panelTitle: { fontSize: '13.5px', fontWeight: '600', lineHeight: '20px' },

      // ── 控件 ──────────────────────────────────────────────────
      button: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
        height: '29px', padding: '0 11px', borderRadius: '8px', cursor: 'pointer',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-1)',
        color: 'var(--mcpmm-text)', fontSize: '12px', fontWeight: '550', whiteSpace: 'nowrap',
      },
      primaryButton: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
        height: '29px', padding: '0 12px', borderRadius: '8px', cursor: 'pointer',
        border: '1px solid transparent', background: 'var(--mcpmm-text)',
        color: 'var(--mcpmm-bg-base)', fontSize: '12px', fontWeight: '600', whiteSpace: 'nowrap',
      },
      link: {
        display: 'inline-flex', alignItems: 'center', gap: '4px', height: '24px', padding: '0 2px',
        border: '0', background: 'transparent', color: 'var(--mcpmm-text-2)',
        fontSize: '12px', fontWeight: '500', cursor: 'pointer',
      },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', height: '26px', padding: '0 10px',
        // 用长写而不是 border 简写：chipActive 只覆盖 borderColor，
        // 简写+长写混用会让 React 在重渲染时告警，也可能丢掉边框。
        borderRadius: '999px', borderWidth: '1px', borderStyle: 'solid', borderColor: 'var(--mcpmm-border)',
        background: 'transparent',
        color: 'var(--mcpmm-text-2)', fontSize: '12px', fontWeight: '500', cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      chipActive: {
        borderColor: 'color-mix(in srgb, var(--mcpmm-text) 42%, transparent)',
        background: 'color-mix(in srgb, var(--mcpmm-text) 9%, transparent)',
        color: 'var(--mcpmm-text)',
        fontWeight: '650',
      },
      segmented: {
        display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '3px', borderRadius: '8px',
        background: 'var(--mcpmm-bg-1)', border: '1px solid var(--mcpmm-border)',
      },
      input: {
        width: '100%', height: '30px', padding: '0 10px', borderRadius: '8px',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)',
        color: 'var(--mcpmm-text)', fontSize: '12px', outline: 'none',
      },
      textarea: {
        width: '100%', minHeight: '92px', padding: '8px 10px', borderRadius: '8px',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)',
        color: 'var(--mcpmm-text)', fontSize: '12px', lineHeight: '19px', outline: 'none',
        resize: 'vertical', fontFamily: 'inherit',
      },
      switchButton: {
        position: 'relative', width: '36px', height: '20px', flex: '0 0 auto', padding: '0',
        borderRadius: '999px', cursor: 'pointer', border: '1px solid var(--mcpmm-border)',
      },
      knob: {
        position: 'absolute', top: '2px', width: '14px', height: '14px', borderRadius: '50%',
        transition: 'left .16s ease, background-color .16s ease',
      },
      star: {
        border: '0', background: 'transparent', padding: '0 1px', cursor: 'pointer',
        fontSize: '13.5px', lineHeight: '1', color: 'var(--mcpmm-text-2)',
      },

      // ── 统计条 ────────────────────────────────────────────────
      statStrip: {
        display: 'flex', alignItems: 'center', gap: '2px', flexWrap: 'wrap',
        padding: '6px', borderRadius: '12px',
        background: 'var(--mcpmm-bg-1)', border: '1px solid var(--mcpmm-border)',
      },
      statItem: {
        display: 'inline-flex', alignItems: 'center', gap: '7px', height: '28px', padding: '0 10px',
        borderRadius: '8px', border: '1px solid transparent', background: 'transparent',
        color: 'var(--mcpmm-text-2)', fontSize: '12px', fontWeight: '500', cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      statItemActive: {
        background: 'var(--mcpmm-bg-base)', borderColor: 'var(--mcpmm-border)', color: 'var(--mcpmm-text)',
        fontWeight: '600',
      },
      statCount: { fontSize: '13.5px', fontWeight: '650', color: 'var(--mcpmm-text)', fontVariantNumeric: 'tabular-nums' },
      statLabel: { fontSize: '12px' },
      statDivider: { width: '1px', height: '16px', background: 'var(--mcpmm-border)', margin: '0 5px', flex: '0 0 auto' },
      statSpacer: { flex: '1 1 auto', minWidth: '8px' },
      rateText: { fontSize: '12px', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      autoProbe: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--mcpmm-text-2)', paddingRight: '4px' },
      // 兼容旧键名（HealthBar 旧结构）
      health: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', border: '1px solid var(--mcpmm-border)', borderRadius: '12px', background: 'var(--mcpmm-bg-1)' },
      healthTop: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      healthRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      healthSpacer: { flex: '1 1 auto' },
      statRow: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' },
      statTile: { display: 'inline-flex', alignItems: 'center', gap: '7px', height: '28px', padding: '0 10px', borderRadius: '8px', border: '1px solid transparent', background: 'transparent', color: 'var(--mcpmm-text-2)', fontSize: '12px', cursor: 'pointer' },
      statTileActive: { background: 'var(--mcpmm-bg-base)', borderColor: 'var(--mcpmm-border)', color: 'var(--mcpmm-text)' },

      // ── 工具条 / 筛选 ──────────────────────────────────────────
      toolbar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      filterBar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: '0' },
      filterLabel: { fontSize: '12px', color: 'var(--mcpmm-text-2)', fontWeight: '550', whiteSpace: 'nowrap' },
      filterChips: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: '0' },
      // 多选状态徽标：和「分组」那组拉开距离，别让人以为是下一个筛选组
      tagHint: {
        display: 'inline-flex', alignItems: 'center', height: '22px', padding: '0 8px',
        borderRadius: '999px', background: 'var(--mcpmm-bg-2)',
        fontSize: '11px', fontWeight: '550', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap',
      },
      searchBox: { position: 'relative', display: 'flex', alignItems: 'center', flex: '1 1 240px', maxWidth: '340px', minWidth: '190px' },
      searchInput: {
        width: '100%', height: '30px', padding: '0 10px 0 30px', borderRadius: '8px',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)',
        color: 'var(--mcpmm-text)', fontSize: '12px', outline: 'none',
      },
      searchIcon: {
        position: 'absolute', left: '9px', top: '0', height: '30px', display: 'flex', alignItems: 'center',
        color: 'var(--mcpmm-text-2)', pointerEvents: 'none', opacity: '.8',
      },
      viewBar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: '0' },
      viewGroup: { display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '3px', borderRadius: '8px', background: 'var(--mcpmm-bg-1)', border: '1px solid var(--mcpmm-border)' },

      // ── 列表 ──────────────────────────────────────────────────
      listCard: {
        display: 'flex', flexDirection: 'column', border: '1px solid var(--mcpmm-border)',
        borderRadius: '12px', overflow: 'hidden', background: 'var(--mcpmm-bg-base)',
      },
      listHead: {
        display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 96px auto', gap: '12px', alignItems: 'center',
        padding: '7px 14px', borderBottom: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-1)',
      },
      listHeadCell: { fontSize: '12px', fontWeight: '600', color: 'var(--mcpmm-text-2)', letterSpacing: '.02em' },
      table: { display: 'flex', flexDirection: 'column' },
      row: { borderBottom: '1px solid var(--mcpmm-border)', background: 'transparent' },
      rowGrid: {
        display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 96px auto', gap: '12px', alignItems: 'center',
        padding: '10px 14px',
      },
      rowMain: { display: 'flex', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap', padding: '10px 14px' },
      rowMainCell: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: '0' },
      rowIdentity: { display: 'flex', flexDirection: 'column', gap: '3px', flex: '1 1 230px', minWidth: '0' },
      rowNameLine: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: '0', flexWrap: 'wrap' },
      rowMetaLine: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0', flexWrap: 'wrap' },
      rowMetaText: { fontSize: '12px', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap' },
      rowMetaChip: {
        fontFamily: FONT_MONO, fontSize: '11px', lineHeight: '15px', padding: '0 6px', borderRadius: '6px',
        border: '1px solid var(--mcpmm-border)', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap',
      },
      rowStatus: { display: 'flex', alignItems: 'center', justifyContent: 'flex-start' },
      rowStatusCell: { display: 'flex', alignItems: 'center', justifyContent: 'flex-start' },
      rowActionsCell: { display: 'flex', alignItems: 'center', gap: '4px', justifyContent: 'flex-end', flexWrap: 'wrap' },
      rowActionCluster: { display: 'flex', alignItems: 'center', gap: '4px', justifyContent: 'flex-end' },
      rowButton: {
        display: 'inline-flex', alignItems: 'center', height: '26px', padding: '0 8px', borderRadius: '8px',
        border: '1px solid transparent', background: 'transparent', color: 'var(--mcpmm-text-2)',
        fontSize: '12px', fontWeight: '500', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' },
      serverName: { fontSize: '13.5px', fontWeight: '600', letterSpacing: '-.005em', whiteSpace: 'nowrap' },
      endpoint: { fontFamily: FONT_MONO, fontSize: '11px', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '420px' },
      inlineRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: '0' },

      // ── 徽标 / 标签 ───────────────────────────────────────────
      badge: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', height: '21px', padding: '0 8px',
        borderRadius: '999px', border: '1px solid transparent', fontSize: '12px', fontWeight: '550',
        whiteSpace: 'nowrap',
      },
      dot: { width: '6px', height: '6px', borderRadius: '50%', flex: '0 0 auto' },
      tag: {
        display: 'inline-flex', alignItems: 'center', height: '19px', padding: '0 7px', borderRadius: '999px',
        background: 'var(--mcpmm-bg-2)', color: 'var(--mcpmm-text-2)', fontSize: '11px', fontWeight: '500',
        whiteSpace: 'nowrap', border: '1px solid transparent',
      },
      tagRow: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', minWidth: '0' },
      history: { display: 'inline-flex', alignItems: 'center', gap: '3px' },
      historyDot: { width: '5px', height: '5px', borderRadius: '50%' },
      severityBadge: { fontSize: '11px', fontWeight: '600', padding: '0 7px', lineHeight: '18px', borderRadius: '999px', border: '1px solid currentColor' },

      // ── 分组 ──────────────────────────────────────────────────
      groupCard: { display: 'flex', flexDirection: 'column', border: '1px solid var(--mcpmm-border)', borderRadius: '12px', overflow: 'hidden', background: 'var(--mcpmm-bg-base)' },
      groupHeader: { display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 12px' },
      groupToggle: { display: 'flex', alignItems: 'center', gap: '9px', flex: '1 1 auto', minWidth: '0', border: '0', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0', textAlign: 'left' },
      groupIcon: { width: '26px', height: '26px', flex: '0 0 auto', borderRadius: '8px', display: 'grid', placeItems: 'center', background: 'var(--mcpmm-bg-2)', fontSize: '13.5px' },
      groupText: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: '0' },
      groupNameRow: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' },
      groupName: { fontSize: '13.5px', fontWeight: '600', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      groupMetaRow: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      groupMeta: { fontSize: '12px', color: 'var(--mcpmm-text-2)', whiteSpace: 'nowrap' },
      chevron: { fontSize: '10px', color: 'var(--mcpmm-text-2)', lineHeight: '1' },
      groupBody: { borderTop: '1px solid var(--mcpmm-border)' },
      renameRow: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 12px 10px' },

      // ── 面板 ──────────────────────────────────────────────────
      panel: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px', borderRadius: '12px', border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-1)' },
      field: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: '0' },
      fieldRow: { display: 'flex', alignItems: 'flex-end', gap: '8px', flexWrap: 'wrap' },
      label: { fontSize: '12px', fontWeight: '550', color: 'var(--mcpmm-text-2)' },
      hint: { fontSize: '12px', lineHeight: '17px', color: 'var(--mcpmm-text-2)' },
      summary: { fontSize: '12px', color: 'var(--mcpmm-text-2)' },
      noteBox: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-text-2)', whiteSpace: 'pre-wrap' },
      code: { fontFamily: FONT_MONO, fontSize: '11px', lineHeight: '17px', margin: '0', maxHeight: '260px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      resultPre: { fontFamily: FONT_MONO, fontSize: '12px', lineHeight: '18px', margin: '0', maxHeight: '340px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      notice: { display: 'flex', alignItems: 'flex-start', gap: '7px', padding: '8px 11px', borderRadius: '8px', fontSize: '12px', lineHeight: '18px', border: '1px solid transparent' },
      ok: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-success)' },
      oauthBox: {
        display: 'flex', flexDirection: 'column', gap: '7px', padding: '10px 12px',
        borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
        border: '1px solid var(--dsw-alias-border-l2, #e7e9ee)',
      },
      oauthTitle: { fontSize: '12.5px', fontWeight: '600', color: 'var(--dsw-alias-label-primary, #1b1d21)' },
      oauthHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
      oauthActionRow: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: '0' },
      oauthWaiting: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #61666b)' },
      oauthHintText: {
        flex: '1 1 220px', minWidth: '0', fontSize: '11.5px', lineHeight: '1.6',
        color: 'var(--dsw-alias-label-secondary, #61666b)',
      },
      oauthButton: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
        height: '28px', padding: '0 14px', borderRadius: '8px', cursor: 'pointer',
        border: '1px solid transparent', background: 'var(--mcpmm-brand, #4d6bfe)', color: '#fff',
        fontSize: '12px', fontWeight: '600', whiteSpace: 'nowrap',
      },
      manualBox: { borderRadius: '10px' },
      manualSummary: {
        cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #61666b)',
        userSelect: 'none', padding: '2px 0',
      },
      badgeOk: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', flex: '0 0 auto',
        padding: '2px 8px', borderRadius: '999px', fontFamily: FONT_MONO, fontSize: '11px',
        color: 'var(--mcpmm-success)', background: 'color-mix(in oklab, var(--mcpmm-success) 12%, transparent)',
      },
      select: {
        height: '30px', padding: '0 26px 0 9px', borderRadius: '8px', flex: '0 0 auto',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-1)',
        color: 'var(--mcpmm-text)', fontSize: '12px', cursor: 'pointer', appearance: 'auto',
      },
      warning: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-warn)' },
      error: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-error)' },
      syncRow: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-text-2)' },
      warn: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-warn, #d08b24)' },

      // ── 空态 / 页脚 ───────────────────────────────────────────
      emptyState: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', padding: '40px 16px', border: '1px dashed var(--mcpmm-border)', borderRadius: '11px' },
      emptyIcon: { fontSize: '22px', lineHeight: '1', opacity: '.55' },
      emptyText: { fontSize: '12px', color: 'var(--mcpmm-text-2)', textAlign: 'center' },
      emptyFilters: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '6px' },
      emptyChip: {
        fontSize: '11.5px', padding: '2px 8px', borderRadius: '999px', color: 'var(--mcpmm-text)',
        background: 'var(--mcpmm-bg-1)', border: '1px solid var(--mcpmm-border)',
      },
      footerNote: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: '11px', lineHeight: '16px', color: 'var(--mcpmm-text-2)', opacity: '.82' },

      // ── 工具中心 ──────────────────────────────────────────────
      toolList: { display: 'flex', flexWrap: 'wrap', gap: '5px', padding: '2px 14px 12px' },
      toolChip: {
        display: 'inline-flex', alignItems: 'center', height: '23px', padding: '0 7px', borderRadius: '6px',
        border: '1px solid var(--mcpmm-border)', background: 'transparent', color: 'var(--mcpmm-text-2)',
        fontFamily: FONT_MONO, fontSize: '11px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      toolListBox: { display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '360px', overflow: 'auto' },
      toolRow: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', padding: '6px 9px', borderRadius: '8px', border: '1px solid transparent', background: 'transparent', color: 'var(--mcpmm-text)', cursor: 'pointer', textAlign: 'left' },
      toolRowName: { fontFamily: FONT_MONO, fontSize: '12px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      candidateList: { display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '300px', overflow: 'auto' },
      candidate: { display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 8px', borderRadius: '8px', border: '1px solid transparent', background: 'transparent', color: 'var(--mcpmm-text)', cursor: 'pointer', textAlign: 'left', fontSize: '12px' },
      advanced: { display: 'flex', flexDirection: 'column', gap: '10px' },
      scopeRow: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },

      // ── 市场 ──────────────────────────────────────────────────
      marketGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(244px, 1fr))', gap: '10px' },
      marketCard: {
        display: 'flex', flexDirection: 'column', gap: '7px', padding: '12px 13px', borderRadius: '12px',
        border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)', minWidth: '0',
      },
      marketCardHead: { display: 'flex', alignItems: 'center', gap: '9px', minWidth: '0' },
      marketAvatar: { width: '26px', height: '26px', flex: '0 0 auto', borderRadius: '8px', display: 'grid', placeItems: 'center', background: 'var(--mcpmm-bg-2)', fontSize: '13.5px' },
      marketName: { fontSize: '13.5px', fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      marketVendor: { fontSize: '11px', color: 'var(--mcpmm-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      marketSummary: { fontSize: '12px', lineHeight: '18px', color: 'var(--mcpmm-text-2)', display: '-webkit-box', WebkitLineClamp: '2', WebkitBoxOrient: 'vertical', overflow: 'hidden', minHeight: '36px' },
      marketFoot: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: 'auto' },
      marketSpacer: { flex: '1 1 auto' },

      // ── 抽屉 / 覆盖层 ─────────────────────────────────────────
      overlay: { position: 'fixed', inset: '0', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', background: 'rgba(8,10,16,.5)', backdropFilter: 'blur(6px)', zIndex: '60' },
      drawer: { display: 'flex', flexDirection: 'column', gap: '12px', width: 'min(820px, 92vw)', maxHeight: '86vh', overflow: 'auto', padding: '18px 20px', borderRadius: '14px', background: 'var(--mcpmm-bg-base)', border: '1px solid var(--mcpmm-border)', boxShadow: '0 24px 64px rgba(0,0,0,.28)' },
      drawerHeader: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      // 右侧抽屉（编辑/新增）：列表留在原处，表单贴右，底部按钮常驻
      overlaySide: { position: 'fixed', inset: '0', zIndex: '60', display: 'flex', justifyContent: 'flex-end', background: 'rgba(8,10,16,.38)', backdropFilter: 'blur(2px)' },
      sideDrawer: { display: 'flex', flexDirection: 'column', width: '560px', maxWidth: '94vw', height: '100%', background: 'var(--mcpmm-bg-base)', borderLeft: '1px solid var(--mcpmm-border)', boxShadow: '-24px 0 64px rgba(0,0,0,.18)' },
      sideHead: { display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '15px 18px 12px', borderBottom: '1px solid var(--mcpmm-border)' },
      sideBody: { flex: '1 1 auto', minHeight: '0', overflow: 'auto', padding: '14px 18px 18px', display: 'flex', flexDirection: 'column', gap: '11px' },
      sideFoot: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', padding: '11px 18px', borderTop: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)' },
      iconButton: { marginLeft: 'auto', width: '28px', height: '28px', flex: '0 0 auto', display: 'grid', placeItems: 'center', padding: '0', borderRadius: '8px', border: '1px solid var(--mcpmm-border)', background: 'var(--mcpmm-bg-base)', color: 'var(--mcpmm-text-2)', cursor: 'pointer', fontSize: '13px', lineHeight: '1' },
      findingRow: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '9px 11px', borderRadius: '8px', border: '1px solid var(--mcpmm-border)' },
      findingTitle: { fontSize: '12px', fontWeight: '600' },
      findingFix: { fontSize: '12px', lineHeight: '17px', color: 'var(--mcpmm-text-2)' },
      findingDetail: { fontSize: '11px', lineHeight: '17px', color: 'var(--mcpmm-text-2)', fontFamily: FONT_MONO },
      findingList: { display: 'flex', flexDirection: 'column', gap: '5px', maxHeight: '420px', overflow: 'auto' },

      // ── 行详情 ────────────────────────────────────────────────
      rowDetail: { padding: '0 14px 12px', background: 'var(--mcpmm-bg-1)', borderTop: '1px solid var(--mcpmm-border)' },
      rowDetailInner: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '10px' },
      rowDetailSection: { display: 'flex', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap', minWidth: '0' },
      rowDetailLabel: { minWidth: '52px', flex: '0 0 auto', fontSize: '12px', fontWeight: '550', color: 'var(--mcpmm-text-2)', paddingTop: '2px' },

      // ── 页面骨架 ──────────────────────────────────────────────
      // 宿主给的高度是固定的，外层容器不滚动：这里必须自己成为滚动容器，否则内容被裁掉。
      // 宿主给的高度固定且外层不滚动：tab 条固定在顶部，内容区自己滚。
      hub: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: '0', overflow: 'hidden' },
      hubScroll: {
        flex: '1 1 auto', minHeight: '0', width: '100%',
        overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', scrollbarGutter: 'stable',
      },
      hubInner: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '14px 22px 28px', maxWidth: '1360px', width: '100%' },
      tabBar: {
        display: 'flex', alignItems: 'center', gap: '2px', flex: '0 0 auto',
        // 底线不画在容器上：画在容器上会整条贯通，未激活的 tab 露出它，
        // 看上去两个 tab 都"有下划线"。改成每个 tab 自带底线。
        // 用 longhand 明确把四边都设为 0：只写 borderBottom:'none' 时，
        // 简写展开顺序不稳，某些引擎仍会留下一条默认边框。
        borderWidth: '0', borderStyle: 'none', borderColor: 'transparent',
        padding: '0 22px',
      },
      tab: {
        appearance: 'none', border: '0', background: 'transparent', cursor: 'pointer',
        padding: '9px 10px 8px',
        // 未激活也给一条淡底线，整条 tab 栏才有"这是一排 tab"的轮廓；
        // 激活项把它换成品牌色，于是"哪条是选中的"一眼可辨。
        // 这里用 longhand 而不是 border-bottom 简写：简写与 borderBottomColor
        // 混用时展开顺序不稳，某些引擎会把宽度/样式一起重置掉。
        borderBottomWidth: '2px', borderBottomStyle: 'solid', borderBottomColor: 'var(--mcpmm-border)',
        borderRadius: '0',
        fontSize: '13.5px', fontWeight: '500', color: 'var(--mcpmm-text-2)',
      },
      // 激活态：品牌色下划线 + 正文色 + 更重的字重。
      // 主题主色可能是黑色（和正文同色），所以字重与颜色也同步加重，不只靠一条线。
      tabActive: {
        color: 'var(--mcpmm-text)', fontWeight: '650',
        borderBottomColor: 'var(--mcpmm-brand)',
      },
    };
    /** 交互态（hover / focus / 动画）只能交给样式表：内联 style 无法表达伪类。 */
    const MCP_CSS = `
.mcpmm-root{--mcpmm-text:var(--dsw-alias-label-primary,inherit);--mcpmm-text-2:var(--dsw-alias-label-secondary,#8a8a8a);--mcpmm-bg-1:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));--mcpmm-bg-2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.11));--mcpmm-bg-base:var(--dsw-alias-bg-base,transparent);--mcpmm-border:var(--dsw-alias-border-l1,rgba(127,127,127,.16));--mcpmm-border-strong:var(--dsw-alias-border-l2,rgba(127,127,127,.3));--mcpmm-brand:var(--dsw-alias-brand-primary,#4d6bfe);--mcpmm-success:var(--dsw-alias-state-success-primary,#2f9e6e);--mcpmm-warn:var(--dsw-alias-state-warn-primary,#d08b24);--mcpmm-error:var(--dsw-alias-state-error-primary,#d0563b);--mcpmm-idle:var(--dsw-alias-state-idle-primary,#8a8a8a)}
.mcpmm-root,.mcpmm-root *,.mcpmm-root *::before,.mcpmm-root *::after{box-sizing:border-box}
.mcpmm-root h1,.mcpmm-root h2,.mcpmm-root h3,.mcpmm-root h4,.mcpmm-root h5,.mcpmm-root p,.mcpmm-root pre{margin:0}
.mcpmm-root button{font:inherit;transition:background-color .16s ease,border-color .16s ease,color .16s ease,opacity .16s ease}
.mcpmm-root button:focus-visible,.mcpmm-root input:focus-visible,.mcpmm-root textarea:focus-visible,.mcpmm-root select:focus-visible{outline:2px solid var(--mcpmm-brand);outline-offset:2px}
.mcpmm-root input:focus,.mcpmm-root textarea:focus,.mcpmm-root select:focus{border-color:var(--mcpmm-brand)!important;box-shadow:0 0 0 3px color-mix(in srgb,var(--mcpmm-brand) 16%,transparent)}
.mcpmm-btn:hover:not(:disabled){background:var(--mcpmm-bg-2)!important;border-color:var(--mcpmm-border-strong)!important}
.mcpmm-btn:disabled{opacity:.55;cursor:default}
.mcpmm-btn--primary:hover:not(:disabled){background:var(--dsw-alias-label-primary, #111)!important;border-color:transparent!important;opacity:.9}
.mcpmm-link:hover{color:var(--mcpmm-text)!important;text-decoration:underline!important}
.mcpmm-row{transition:background-color .14s ease}
.mcpmm-row:hover{background:var(--mcpmm-bg-2)}
.mcpmm-row:last-child{border-bottom:0!important}
.mcpmm-group-header:hover{background:var(--mcpmm-bg-2)}
.mcpmm-stat:hover{background:var(--mcpmm-bg-2)!important;border-color:var(--mcpmm-border-strong)!important}
.mcpmm-tool-row:hover{background:var(--mcpmm-bg-2)!important;border-color:var(--mcpmm-border-strong)!important}
.mcpmm-tool-chip:hover{background:var(--mcpmm-bg-2)!important;border-color:var(--mcpmm-border-strong)!important}
.mcpmm-root input::placeholder,.mcpmm-root textarea::placeholder{color:var(--mcpmm-text-2);opacity:.72}
.mcpmm-root button[aria-pressed].mcpmm-chip:hover,.mcpmm-root button.mcpmm-chip:hover{border-color:var(--mcpmm-border-strong)!important}
.mcpmm-meta + .mcpmm-meta::before{content:'·';margin-right:7px;opacity:.55}
.mcpmm-overlay{animation:mcpmm-fade .16s ease}
.mcpmm-drawer{animation:mcpmm-pop .18s ease}
/* 编辑/导入/导出面板开在列表上方，给一个入场动效，点完能看出"确实开了" */
.mcpmm-panel{animation:mcpmm-pop .18s ease}
/* 右侧抽屉：从右边滑入，和居中弹窗的 pop 区分开 */
.mcpmm-side{animation:mcpmm-slide .18s ease}
@keyframes mcpmm-slide{from{transform:translateX(28px);opacity:.55}to{transform:none;opacity:1}}
@media (prefers-reduced-motion: reduce){.mcpmm-side{animation:none}}
/* 筛选：一组 = 小标题 + 轨道 + 药丸。选中只能有一套长相：染色 + 深边框 + 勾 + 加粗，别的都不是选中。 */
.mcpmm-filters{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.mcpmm-fgroup{display:inline-flex;align-items:center;gap:8px;min-width:0}
.mcpmm-flabel{font-size:12px;font-weight:550;color:var(--mcpmm-text-2);white-space:nowrap;letter-spacing:.01em}
.mcpmm-track{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:var(--mcpmm-bg-1);min-width:0;flex-wrap:wrap}
.mcpmm-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--mcpmm-text-2);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;line-height:1}
.mcpmm-pill:hover:not([aria-pressed="true"]):not(:disabled){background:var(--mcpmm-bg-2);color:var(--mcpmm-text)}
.mcpmm-pill[aria-pressed="true"]{background:color-mix(in srgb,var(--mcpmm-text) 9%,transparent);border-color:color-mix(in srgb,var(--mcpmm-text) 42%,transparent);color:var(--mcpmm-text);font-weight:650}
.mcpmm-pill:disabled{opacity:.4;cursor:default}
.mcpmm-pill-n{font-variant-numeric:tabular-nums;font-weight:600;opacity:.85}
.mcpmm-pill-ck{display:none;width:12px;height:12px;flex:0 0 auto}
.mcpmm-pill[aria-pressed="true"] .mcpmm-pill-ck{display:inline-block}
.mcpmm-pill[aria-pressed="true"] .mcpmm-pill-dot{display:none}
/* 鼠标点完留下的黑色焦点框会被误读成"选中"，只有键盘导航才画框。 */
.mcpmm-root button:focus:not(:focus-visible){outline:none!important}
.mcpmm-root .mcpmm-pill:focus-visible{outline:2px solid var(--mcpmm-brand);outline-offset:1px}
.mcpmm-tab:hover{color:var(--mcpmm-text)!important}
.mcpmm-tab:focus-visible{outline:2px solid var(--mcpmm-brand);outline-offset:-2px}
.mcpmm-row .mcpmm-hover-actions{opacity:0;transition:opacity .14s ease}
.mcpmm-row:hover .mcpmm-hover-actions,.mcpmm-row:focus-within .mcpmm-hover-actions{opacity:1}
.mcpmm-market-card{transition:border-color .16s ease,transform .16s ease,box-shadow .16s ease}
.mcpmm-market-card:hover{border-color:var(--mcpmm-border-strong)!important;transform:translateY(-1px);box-shadow:0 6px 18px rgba(0,0,0,.06)}
.mcpmm-row-grid{align-items:center}
.mcpmm-root ::-webkit-scrollbar{width:9px;height:9px}
.mcpmm-root ::-webkit-scrollbar-thumb{background:var(--mcpmm-border-strong);border-radius:999px;border:2px solid transparent;background-clip:padding-box}
.mcpmm-root ::-webkit-scrollbar-track{background:transparent}
@keyframes mcpmm-fade{from{opacity:0}to{opacity:1}}
@keyframes mcpmm-spin{to{transform:rotate(360deg)}}
.mcpmm-spinner{display:inline-block;width:11px;height:11px;border:2px solid var(--mcpmm-border);
  border-top-color:var(--mcpmm-text-2);border-radius:50%;animation:mcpmm-spin .8s linear infinite;
  vertical-align:-1px}
@keyframes mcpmm-pop{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}
`;

    function StyleTag() {
      return h('style', { 'data-mcp-manager': 'panel-styles' }, MCP_CSS);
    }

    const STATUS_COLORS = {
      connected: 'var(--dsw-alias-state-success-primary, #2f9e6e)',
      disabled: 'var(--dsw-alias-state-idle-primary, #8a8a8a)',
      'no-tools': 'var(--dsw-alias-state-warn-primary, #d08b24)',
      failed: 'var(--dsw-alias-state-error-primary, #d0563b)',
      'not-provisioned': 'var(--dsw-alias-state-warn-primary, #d08b24)',
    };

    // ── 基础设施 ────────────────────────────────────────────────────────────

    function format(t, key, values) {
      const template = t(key);
      if (typeof template !== 'string') return key;
      return Object.entries(values ?? {}).reduce(
        (text, [name, value]) => text.split(`{${name}}`).join(String(value)),
        template,
      );
    }

    /** token 数量级展示（1.2k / 34k / 1.2M），与 host 的 formatTokens 同口径。 */
    function formatTokenAmount(value) {
      const number = Number(value);
      if (!Number.isFinite(number) || number <= 0) return '0';
      if (number < 1000) return String(Math.round(number));
      if (number < 1_000_000) return `${(number / 1000).toFixed(number < 10_000 ? 1 : 0)}k`;
      return `${(number / 1_000_000).toFixed(1)}M`;
    }

    function tokenOf() {
      try {
        const token = globalThis.__MCP_MANAGER_TOKEN__;
        if (typeof token === 'string' && token !== '') return token;
      } catch {
        /* 某些沙箱里 globalThis 访问受限，继续走 meta 兜底 */
      }
      // host 还会注入 <meta name="mcp-manager-token">：即使内联脚本被 CSP/缓存影响也能拿到
      try {
        const meta = typeof document !== 'undefined'
          ? document.querySelector('meta[name="mcp-manager-token"]')
          : undefined;
        const content = meta?.getAttribute?.('content');
        return typeof content === 'string' ? content : '';
      } catch {
        return '';
      }
    }

    async function request(url, options) {
      const headers = {
        accept: 'application/json',
        'x-mcp-manager-token': tokenOf(),
        ...(options?.body ? { 'content-type': 'application/json' } : {}),
      };
      const response = await fetch(url, { cache: 'no-store', ...options, headers });
      let payload;
      try {
        payload = await response.json();
      } catch {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      if (!response.ok || !payload?.ok) {
        const error = new Error(payload?.message ?? `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return payload;
    }

    /** 401/403 = 还没进业务逻辑，换通道重试是安全的（不会重复执行副作用）。 */
    function shouldSwitchChannel(error) {
      return (error?.status === 401 || error?.status === 403) && apiMode !== 'secure';
    }

    const api = {
      state: async () => {
        if (apiMode === 'secure') return request(API_STATE_SECURE);
        try {
          const payload = await request(API_STATE);
          if (apiMode === 'auto') apiMode = 'token';
          return payload;
        } catch (error) {
          // state 是幂等 GET：任何失败（含断网/超时）都值得换通道再试一次
          if (apiMode === 'secure') throw error;
          apiMode = 'secure';
          return request(API_STATE_SECURE);
        }
      },
      action: async (method, params) => {
        const body = JSON.stringify({ method, params: params ?? {} });
        const options = { method: 'POST', body };
        if (apiMode === 'secure') {
          const payload = await request(API_ACTION_SECURE, options);
          return payload.result ?? payload;
        }
        try {
          const payload = await request(API_ACTION, options);
          return payload.result ?? payload;
        } catch (error) {
          if (!shouldSwitchChannel(error)) throw error;
          apiMode = 'secure';
          const payload = await request(API_ACTION_SECURE, options);
          return payload.result ?? payload;
        }
      },
    };

    async function copyText(text) {
      if (typeof navigator === 'undefined' || typeof navigator?.clipboard?.writeText !== 'function') {
        throw new Error('clipboard-unavailable');
      }
      await navigator.clipboard.writeText(String(text ?? ''));
    }

    async function copyDiagnostics(result) {
      const lines = [
        result?.error ?? '',
        result?.exitCode !== undefined ? `exitCode=${result.exitCode}` : '',
        result?.stderr ?? '',
      ].filter(Boolean);
      try {
        await copyText(lines.join('\n'));
      } catch {
        /* 剪贴板不可用时忽略 */
      }
    }

    // ── 数据读取（对可选字段全部做防御式读取）─────────────────────────────

    function prefsServersOf(state) {
      const servers = state?.prefs?.servers;
      return servers !== null && typeof servers === 'object' ? servers : {};
    }

    function prefsOf(state, server) {
      const map = prefsServersOf(state);
      const name = server?.serverName;
      const value = typeof name === 'string' ? map[name] : undefined;
      return value !== null && typeof value === 'object' ? value : {};
    }

    function isPinned(server, prefs) {
      if (typeof server?.pinned === 'boolean') return server.pinned;
      return prefs?.pinned === true;
    }

    function toolNamesOf(server) {
      return Array.isArray(server?.toolNames) ? server.toolNames : [];
    }

    function historyOf(server, prefs) {
      const list = Array.isArray(prefs?.history) ? prefs.history : Array.isArray(server?.history) ? server.history : [];
      return list.slice(-HISTORY_DOTS);
    }

    function remoteNameOf(result) {
      const remote = result?.serverNameRemote ?? result?.serverInfo?.name;
      return typeof remote === 'string' ? remote : '';
    }

    function probeRateText(t, prefsServers) {
      let ok = 0;
      let total = 0;
      for (const entry of Object.values(prefsServers ?? {})) {
        const history = Array.isArray(entry?.history) ? entry.history.slice(-HISTORY_DOTS) : [];
        for (const item of history) {
          total += 1;
          if (item?.ok === true) ok += 1;
        }
      }
      // 没有历史时不占位，避免首屏出现一句「还没有探针历史」的噪声；提示挂在按钮 title 上。
      if (total === 0) return '';
      return format(t, 'health.successRate', { ok, total, pct: Math.round((ok / total) * 100) });
    }

    function clampInt(value, min, max, fallback) {
      const parsed = Number.parseInt(String(value ?? ''), 10);
      if (!Number.isFinite(parsed)) return fallback;
      return Math.min(Math.max(parsed, min), max);
    }

    function advancedChanges(form) {
      return {
        reconnect: {
          enabled: form.reconnectEnabled !== false,
          initialDelayMs: clampInt(form.initialDelayMs, ...RECONNECT_LIMITS.initialDelayMs, 500),
          maxDelayMs: clampInt(form.maxDelayMs, ...RECONNECT_LIMITS.maxDelayMs, 30000),
          maxAttempts: clampInt(form.maxAttempts, ...RECONNECT_LIMITS.maxAttempts, 10),
        },
        failOnStartupError: form.failOnStartupError === true,
        maxInstructionBytes: clampInt(form.maxInstructionBytes, ...MAX_INSTRUCTION_BYTES, 32768),
      };
    }

    // ── 视图模式 / 服务商归类（v0.4）────────────────────────────────────────

    /** 视图模式：apps=按域名分组（域名取自连接地址），tags=按标签分组，flat=平铺。 */
    function readStoredView() {
      try {
        const value = globalThis.localStorage?.getItem?.(VIEW_STORAGE_KEY);
        return value === 'flat' || value === 'tags' ? value : 'apps';
      } catch {
        return 'apps';
      }
    }

    function storeView(mode) {
      try {
        globalThis.localStorage?.setItem?.(VIEW_STORAGE_KEY, mode === 'flat' || mode === 'tags' ? mode : 'apps');
      } catch {
        /* localStorage 不可用时只丢失记忆，不影响功能 */
      }
    }

    /** 单个服务所属应用（host 正常会给 server.app；缺省时退化成独立服务）。 */
    function appOfServer(server) {
      const app = server?.app;
      if (app !== null && typeof app === 'object' && typeof app.id === 'string' && app.id !== '') return app;
      const name = String(server?.serverName ?? 'unknown');
      return { id: `server:${name}`, name, source: 'self', singleton: true };
    }

    /** state.apps（全量聚合）优先；旧 host 未提供时按 server.app 现场聚合。 */
    function appsOf(state) {
      const provided = Array.isArray(state?.apps)
        ? state.apps.filter((app) => app !== null && typeof app === 'object' && typeof app.id === 'string')
        : [];
      if (provided.length > 0) return provided;
      const servers = Array.isArray(state?.servers) ? state.servers : [];
      const groups = new Map();
      for (const server of servers) {
        const app = appOfServer(server);
        const group = groups.get(app.id) ?? {
          id: app.id,
          name: app.name,
          ...(app.icon ? { icon: app.icon } : {}),
          ...(app.vendor ? { vendor: app.vendor } : {}),
          ...(app.domain ? { domain: app.domain } : {}),
          ...(app.owner ? { owner: app.owner } : {}),
          ...(app.registrar ? { registrar: app.registrar } : {}),
          source: app.source,
          singleton: true,
          serverIds: [],
          serverNames: [],
          total: 0,
          connected: 0,
          failed: 0,
          disabled: 0,
          noTools: 0,
          notProvisioned: 0,
          toolCount: 0,
          pinnedCount: 0,
        };
        group.serverIds.push(server.id);
        group.serverNames.push(server.serverName);
        group.total += 1;
        group.singleton = group.total <= 1;
        if (server.status === 'connected') group.connected += 1;
        else if (server.status === 'failed') group.failed += 1;
        else if (server.status === 'disabled') group.disabled += 1;
        else if (server.status === 'no-tools') group.noTools += 1;
        else if (server.status === 'not-provisioned') group.notProvisioned += 1;
        if (Number.isFinite(server.toolCount)) group.toolCount += server.toolCount;
        if (server.pinned === true) group.pinnedCount += 1;
        groups.set(app.id, group);
      }
      return [...groups.values()].sort((left, right) => right.total - left.total || left.name.localeCompare(right.name));
    }

    /** 服务排序：pinned → serverName → id（组内与独立服务区共用）。 */
    function compareServers(left, right, pinnedOf) {
      const pinnedDelta = (pinnedOf(right) ? 1 : 0) - (pinnedOf(left) ? 1 : 0);
      if (pinnedDelta !== 0) return pinnedDelta;
      return String(left.serverName ?? '').localeCompare(String(right.serverName ?? ''))
        || String(left.id ?? '').localeCompare(String(right.id ?? ''));
    }

    // ── 基础组件 ────────────────────────────────────────────────────────────

    function Badge({ t, status, label }) {
      const color = STATUS_COLORS[status] ?? STATUS_COLORS.disabled;
      return h('span', {
        style: {
          ...styles.badge,
          color,
          background: `color-mix(in srgb, ${color} 14%, transparent)`,
          borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
        },
      },
      h('span', { style: { ...styles.dot, background: color } }),
      h('span', null, label ?? t(`status.${status}`)));
    }

    function Tag({ children, title }) {
      return h('span', { style: styles.tag, title, className: 'mcpmm-tag' }, children);
    }

    function Switch({ t, enabled, busy, onToggle, ariaLabel }) {
      const label = ariaLabel ?? (enabled ? t('toggleOff') : t('toggleOn'));
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': enabled === true,
        'aria-label': label,
        title: label,
        disabled: busy,
        className: 'mcpmm-switch',
        style: {
          ...styles.switchButton,
          background: enabled ? 'var(--dsw-alias-state-success-primary, #2f9e6e)' : 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.16))',
          borderColor: enabled ? 'transparent' : 'var(--dsw-alias-border-l2, rgba(127,127,127,.3))',
          opacity: busy ? 0.5 : 1,
        },
        onClick: onToggle,
      }, h('span', {
        style: {
          ...styles.knob,
          left: enabled ? '19px' : '2px',
          background: enabled ? '#fff' : 'var(--dsw-alias-label-secondary, #8a8a8a)',
          boxShadow: '0 1px 2px rgba(0,0,0,.28)',
        },
      }));
    }

    /**
     * 筛选药丸：一个组件管住「选中长什么样」，避免每处各写一套。
     * 选中 = 染色底 + 深边框 + 勾 + 加粗；未选中 = 透明无边框。
     */
    function FilterPill({ label, count, dotColor, pressed, disabled, title, onClick }) {
      const hasCount = Number.isFinite(Number(count));
      return h('button', {
        type: 'button',
        className: 'mcpmm-pill',
        'aria-pressed': pressed === true,
        disabled: disabled === true,
        title: title ?? label,
        onClick,
      },
      dotColor
        ? h('span', { className: 'mcpmm-pill-dot', 'aria-hidden': 'true', style: { width: '7px', height: '7px', borderRadius: '50%', background: dotColor, flex: '0 0 auto' } })
        : null,
      h('svg', {
        className: 'mcpmm-pill-ck', viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
        stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'm5 13 4 4L19 7' })),
      h('span', null, label),
      hasCount ? h('span', { className: 'mcpmm-pill-n' }, String(Number(count))) : null);
    }

    function Field({ label, hint, children }) {
      return h('label', { style: styles.field, className: 'mcpmm-field' },
        h('span', { style: styles.label }, label),
        children,
        hint ? h('span', { style: styles.hint }, hint) : null);
    }

    function PinStar({ t, pinned, busy, onToggle }) {
      const label = pinned ? t('pin.unpin') : t('pin.pin');
      return h('button', {
        type: 'button',
        'aria-pressed': pinned === true,
        'aria-label': label,
        title: label,
        disabled: busy,
        className: 'mcpmm-pin',
        style: {
          ...styles.star,
          color: pinned ? 'var(--dsw-alias-state-warn-primary, #d08b24)' : 'var(--dsw-alias-label-secondary, #8a8a8a)',
          opacity: busy ? 0.5 : (pinned ? 1 : 0.55),
        },
        onClick: onToggle,
      }, pinned ? '★' : '☆');
    }

    function ProbeHistoryDots({ t, history }) {
      const entries = Array.isArray(history) ? history.slice(-HISTORY_DOTS) : [];
      if (entries.length === 0) return null;
      return h('span', { style: styles.history, 'aria-label': t('history.label'), title: t('history.label') },
        entries.map((entry, index) => {
          const ok = entry?.ok === true;
          const at = Number(entry?.at);
          const when = Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : '';
          const latency = Number.isFinite(Number(entry?.latencyMs)) ? `${entry.latencyMs}ms` : '';
          const title = [when, ok ? t('history.ok') : t('history.fail'), latency].filter(Boolean).join(' · ');
          return h('span', {
            key: index,
            title,
            style: {
              ...styles.historyDot,
              background: ok ? 'var(--dsw-alias-state-success-primary, #2f9e6e)' : 'var(--dsw-alias-state-error-primary, #d0563b)',
            },
          });
        }));
    }

    // ── 健康概览条 ──────────────────────────────────────────────────────────

    function HealthBar({
      t, statusCounts, statusFilter, onStatusFilter, rateText,
      probeAll, onProbeAll, autoProbe, autoProbeBusy, onToggleAutoProbe,
    }) {
      const busy = probeAll?.busy === true;
      const doneText = !busy && Number(probeAll?.total) > 0
        ? format(t, 'health.probeAllDone', { done: probeAll.total, total: probeAll.total, ok: probeAll.ok ?? 0 })
        : null;
      return h('section', { className: 'mcpmm-card', style: styles.health, 'aria-label': t('health.statusLabel') },
        h('div', { style: styles.healthTop },
          h('div', { style: styles.statRow },
            STATUS_KEYS.map((key) => {
              const active = statusFilter === key;
              const color = STATUS_COLORS[key] ?? STATUS_COLORS.disabled;
              return h('button', {
                key,
                type: 'button',
                className: 'mcpmm-stat',
                'aria-pressed': active,
                title: t(`status.${key}`),
                style: active ? { ...styles.statTile, ...styles.statTileActive } : styles.statTile,
                onClick: () => onStatusFilter(active ? '' : key),
              },
              h('span', {
                style: {
                  ...styles.statCount,
                  color: active ? 'var(--dsw-alias-brand-primary, #4d6bfe)' : 'inherit',
                },
              }, statusCounts?.[key] ?? 0),
              h('span', { style: styles.statLabel },
                h('span', { style: { ...styles.dot, background: color } }),
                t(`status.${key}`)));
            })),
          h('div', { style: styles.healthRow },
            h('button', {
              type: 'button',
              className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton,
              onClick: onProbeAll,
              disabled: busy,
              'aria-busy': busy,
            }, busy ? format(t, 'health.probingCount', { done: probeAll?.done ?? 0, total: probeAll?.total ?? 0 }) : t('health.probeAll')),
            rateText ? h('span', { style: styles.rateText }, rateText) : null,
            doneText ? h('span', { role: 'status', style: styles.hint }, doneText) : null)),
        h('div', { style: styles.healthRow },
          h('span', { style: styles.hint }, t('health.autoProbeHint')),
          h('span', { style: styles.healthSpacer }),
          h('span', { style: styles.autoProbe },
            h('span', { style: styles.label }, t('health.autoProbe')),
            h(Switch, { t, enabled: autoProbe === true, busy: autoProbeBusy, onToggle: onToggleAutoProbe, ariaLabel: t('health.autoProbe') }))));
    }

    // ── 工具中心 ────────────────────────────────────────────────────────────

    function ToolCenter({ t, onOpenTool }) {
      const [open, setOpen] = React.useState(false);
      const [query, setQuery] = React.useState('');
      const [catalog, setCatalog] = React.useState(undefined);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');

      const load = async (searchTerm) => {
        setBusy(true);
        setError('');
        try {
          const result = await api.action('tools', { query: String(searchTerm ?? ''), limit: TOOL_CENTER_LIMIT });
          setCatalog(result ?? {});
        } catch (failure) {
          setError(format(t, 'tools.loadFailed', { message: String(failure?.message ?? failure) }));
        } finally {
          setBusy(false);
        }
      };

      React.useEffect(() => {
        if (!open) return;
        if (catalog !== undefined) return;
        load('');
      }, [open]);

      const tools = Array.isArray(catalog?.tools) ? catalog.tools : [];
      const total = Number.isFinite(Number(catalog?.total)) ? Number(catalog.total) : tools.length;
      const returned = Number.isFinite(Number(catalog?.returned)) ? Number(catalog.returned) : tools.length;
      const truncated = catalog?.truncated === true;

      return h('div', {
        className: 'mcpmm-card mcpmm-panel',
        style: open ? styles.panel : { ...styles.panel, padding: '11px 14px', gap: '0px' },
      },
        h('div', {
          style: open
            ? { ...styles.healthRow, paddingBottom: '10px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.16))' }
            : styles.healthRow,
        },
          h('button', {
            type: 'button',
            className: 'mcpmm-link',
            style: {
              ...styles.link,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '13px',
              fontWeight: 600,
              color: 'var(--dsw-alias-label-primary)',
            },
            'aria-expanded': open === true,
            onClick: () => setOpen((value) => !value),
          }, `${open ? '▾' : '▸'} ${t('tools.center')}`),
          catalog !== undefined ? h('span', { style: styles.hint }, format(t, 'tools.total', { total, returned })) : null,
          truncated ? h('span', { style: styles.warning }, format(t, 'tools.truncated', { returned })) : null),
        open
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', { style: styles.healthRow },
              h('input', {
                style: { ...styles.input, flex: '1 1 220px' },
                value: query,
                placeholder: t('tools.searchPlaceholder'),
                'aria-label': t('tools.searchPlaceholder'),
                onChange: (event) => setQuery(event.target.value),
                onKeyDown: (event) => {
                  if (event?.key === 'Enter') load(query);
                },
              }),
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => load(query), disabled: busy }, busy ? t('loading') : t('tools.search')),
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => load(query), disabled: busy }, t('tools.refresh'))),
            error ? h('p', { style: styles.error }, error) : null,
            busy && catalog === undefined ? h('p', { style: styles.hint }, t('tools.loading')) : null,
            tools.length === 0 && !busy && catalog !== undefined
              ? h('p', { style: styles.hint }, t('tools.empty'))
              : null,
            tools.length > 0
              ? h('div', null,
                h('p', { style: styles.hint }, t('tools.clickHint')),
                h('div', { style: styles.toolListBox },
                  tools.map((tool) => h('button', {
                    key: `${tool.serverName}/${tool.toolName}`,
                    type: 'button',
                    className: 'mcpmm-tool-row', style: styles.toolRow,
                    title: String(tool.publicName ?? ''),
                    onClick: () => onOpenTool({ serverName: tool.serverName, toolName: tool.toolName }),
                  },
                  h('span', { className: 'mcpmm-tool-name', style: styles.toolRowName }, String(tool.publicName ?? `${tool.serverName}/${tool.toolName}`)),
                  h('span', { style: styles.hint }, String(tool.description ?? ''))))))
              : null)
          : null);
    }

    // ── 工具试用抽屉 ────────────────────────────────────────────────────────

    function ToolDrawer({ t, selection, onClose }) {
      const [detail, setDetail] = React.useState(undefined);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState('');
      const [argumentsText, setArgumentsText] = React.useState('');
      const [schemaOpen, setSchemaOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [confirming, setConfirming] = React.useState(false);
      const [result, setResult] = React.useState(undefined);
      const [error, setError] = React.useState('');
      const [copied, setCopied] = React.useState(false);
      const argsRef = React.useRef(null);

      const toolName = selection?.toolName ?? '';
      const serverKey = selection?.serverId ?? selection?.serverName ?? '';

      React.useEffect(() => {
        let active = true;
        setDetail(undefined);
        setLoading(true);
        setLoadError('');
        setArgumentsText('');
        setResult(undefined);
        setError('');
        setConfirming(false);
        setSchemaOpen(false);
        api.action('toolDetail', { server: serverKey, tool: toolName })
          .then((value) => {
            if (!active) return;
            setDetail(value);
            const sample = value?.sampleArguments;
            setArgumentsText(JSON.stringify(sample !== undefined ? sample : {}, null, 2));
          })
          .catch((failure) => {
            if (active) setLoadError(format(t, 'drawer.loadFailed', { message: String(failure?.message ?? failure) }));
          })
          .finally(() => {
            if (active) setLoading(false);
          });
        return () => { active = false; };
      }, [serverKey, toolName]);

      React.useEffect(() => {
        if (loading) return;
        if (argsRef.current && typeof argsRef.current.focus === 'function') argsRef.current.focus();
      }, [loading]);

      const parseArguments = () => {
        const trimmed = argumentsText.trim();
        if (trimmed === '') return {};
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (failure) {
          throw new Error(format(t, 'drawer.invalidJson', { message: String(failure?.message ?? failure) }));
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(t('drawer.argsObject'));
        }
        return parsed;
      };

      const invoke = async (dryRun) => {
        setBusy(true);
        setConfirming(false);
        setError('');
        try {
          const args = parseArguments();
          const value = await api.action('invoke', {
            server: serverKey,
            tool: toolName,
            arguments: args,
            ...(dryRun ? { dryRun: true } : {}),
          });
          setResult(value ?? {});
          setConfirming(false);
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        } finally {
          setBusy(false);
        }
      };

      const onExecuteClick = () => {
        if (!confirming) {
          setConfirming(true);
          return;
        }
        invoke(false);
      };

      const fillSample = () => {
        const sample = detail?.sampleArguments;
        setArgumentsText(JSON.stringify(sample !== undefined ? sample : {}, null, 2));
      };

      const fullText = typeof result?.text === 'string' ? result.text : '';
      const shownText = fullText.length > RESULT_PREVIEW_CHARS ? fullText.slice(0, RESULT_PREVIEW_CHARS) : fullText;
      const truncated = result?.truncated === true || fullText.length > RESULT_PREVIEW_CHARS;
      const resultOk = result?.ok === true && result?.isError !== true;

      const copyResult = async () => {
        try {
          await copyText(fullText);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch (failure) {
          setError(format(t, 'drawer.copyFailed', { message: String(failure?.message ?? failure) }));
        }
      };

      const onKeyDown = (event) => {
        if (event?.key === 'Escape') onClose();
      };

      return h('div', { className: 'mcpmm-overlay', style: styles.overlay, role: 'presentation' },
        h('div', {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': format(t, 'drawer.title', { tool: toolName }),
          tabIndex: -1,
          className: 'mcpmm-drawer', style: styles.drawer,
          onKeyDown,
        },
        h('div', { className: 'mcpmm-drawer-header', style: styles.drawerHeader },
          h('h4', { style: styles.panelTitle }, format(t, 'drawer.title', { tool: toolName })),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: onClose }, t('drawer.close'))),
        h('p', { style: styles.hint },
          `${t('drawer.server')}: ${detail?.serverName ?? selection?.serverName ?? ''} · ${t('drawer.tool')}: ${detail?.publicName ?? toolName}`),
        loading ? h('p', { style: styles.hint }, t('drawer.loading')) : null,
        loadError ? h('p', { style: styles.error }, loadError) : null,
        detail
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', null,
              h('span', { style: styles.label }, t('drawer.description')),
              h('p', { style: styles.hint }, String(detail.description ?? '—'))),
            h('div', null,
              h('button', {
                type: 'button',
                className: 'mcpmm-link', style: styles.link,
                'aria-expanded': schemaOpen === true,
                onClick: () => setSchemaOpen((value) => !value),
              }, schemaOpen ? t('drawer.hideSchema') : t('drawer.showSchema')),
              schemaOpen
                ? h('pre', { style: { ...styles.code, maxHeight: '220px' } }, JSON.stringify(detail.parameters ?? {}, null, 2))
                : null),
            h(Field, { label: t('drawer.arguments') },
              h('textarea', {
                ref: argsRef,
                style: { ...styles.textarea, minHeight: '96px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
                value: argumentsText,
                'aria-label': t('drawer.arguments'),
                onChange: (event) => setArgumentsText(event.target.value),
              })),
            h('div', { style: styles.healthRow },
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: fillSample }, t('drawer.sample')),
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => invoke(true), disabled: busy }, busy ? t('drawer.running') : t('drawer.dryRun')),
              h('button', {
                type: 'button',
                style: confirming ? { ...styles.primaryButton, borderColor: 'var(--dsw-alias-state-error-primary, #d0563b)' } : styles.primaryButton,
                onClick: onExecuteClick,
                disabled: busy,
              }, busy ? t('drawer.running') : confirming ? t('drawer.confirmExecute') : t('drawer.execute')),
              confirming
                ? h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => setConfirming(false), disabled: busy }, t('drawer.cancelConfirm'))
                : null),
            confirming ? h('p', { style: styles.warning }, t('drawer.confirmHint')) : null,
            error ? h('p', { style: styles.error }, error) : null,
            result
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
                  h('span', { style: resultOk ? styles.ok : styles.error },
                    resultOk
                      ? format(t, 'drawer.resultOk', { duration: result?.durationMs ?? 0 })
                      : format(t, 'drawer.resultError', { message: result?.error?.message ?? result?.message ?? '' })),
                  h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: copyResult }, copied ? t('drawer.copied') : t('drawer.copy'))),
                result?.code ? h('p', { style: styles.hint }, format(t, 'drawer.code', { code: result.code })) : null,
                result?.dryRun === true ? h('p', { style: styles.ok }, t('drawer.dryRunDone')) : null,
                truncated ? h('p', { style: styles.warning }, t('drawer.truncated')) : null,
                h('pre', { style: styles.resultPre }, shownText === '' ? t('drawer.emptyText') : shownText))
              : h('p', { style: styles.hint }, t('drawer.noResult')))
          : null));
    }

    // ── 高级配置折叠区 ──────────────────────────────────────────────────────

    function AdvancedFields({ t, form, update, open, onToggle }) {
      return h('div', { style: styles.advanced },
        h('button', {
          type: 'button',
          className: 'mcpmm-link', style: styles.link,
          'aria-expanded': open === true,
          onClick: onToggle,
        }, `${open ? '▾' : '▸'} ${t('advanced.title')}`),
        open
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('label', { style: styles.candidate },
              h('input', {
                type: 'checkbox',
                checked: form.reconnectEnabled !== false,
                'aria-label': t('advanced.reconnectEnabled'),
                onChange: update('reconnectEnabled'),
              }),
              t('advanced.reconnectEnabled')),
            h('div', { style: styles.fieldRow },
              h(Field, { label: t('advanced.initialDelayMs') },
                h('input', {
                  className: 'mcpmm-input', style: styles.input, type: 'number', min: 100, max: 60000,
                  value: form.initialDelayMs, 'aria-label': t('advanced.initialDelayMs'), onChange: update('initialDelayMs'),
                })),
              h(Field, { label: t('advanced.maxDelayMs') },
                h('input', {
                  className: 'mcpmm-input', style: styles.input, type: 'number', min: 100, max: 300000,
                  value: form.maxDelayMs, 'aria-label': t('advanced.maxDelayMs'), onChange: update('maxDelayMs'),
                })),
              h(Field, { label: t('advanced.maxAttempts') },
                h('input', {
                  className: 'mcpmm-input', style: styles.input, type: 'number', min: 1, max: 100,
                  value: form.maxAttempts, 'aria-label': t('advanced.maxAttempts'), onChange: update('maxAttempts'),
                }))),
            h('label', { style: styles.candidate },
              h('input', {
                type: 'checkbox',
                checked: form.failOnStartupError === true,
                'aria-label': t('advanced.failOnStartupError'),
                onChange: update('failOnStartupError'),
              }),
              t('advanced.failOnStartupError')),
            h(Field, { label: t('advanced.maxInstructionBytes') },
              h('input', {
                className: 'mcpmm-input', style: styles.input, type: 'number', min: 1024, max: 1048576,
                value: form.maxInstructionBytes, 'aria-label': t('advanced.maxInstructionBytes'), onChange: update('maxInstructionBytes'),
              })),
            h('p', { style: styles.hint }, t('advanced.hint')))
          : null);
    }

    // ── 编辑/新增表单 ───────────────────────────────────────────────────────

    function emptyForm() {
      return {
        serverName: '',
        transport: 'streamable-http',
        url: '',
        headers: '',
        command: '',
        args: '[]',
        env: '',
        cwd: '',
        timeout: '180000',
        enabled: true,
        reconnectEnabled: true,
        initialDelayMs: '500',
        maxDelayMs: '30000',
        maxAttempts: '10',
        failOnStartupError: false,
        maxInstructionBytes: '32768',
      };
    }

    function formFromConfig(config) {
      const base = emptyForm();
      if (!config) return base;
      const advanced = config.advanced !== null && typeof config.advanced === 'object' ? config.advanced : {};
      const reconnect = advanced.reconnect !== null && typeof advanced.reconnect === 'object' ? advanced.reconnect : {};
      const masked = config.urlMasked === true;
      return {
        ...base,
        serverName: config.serverName ?? '',
        transport: config.transport === 'stdio' ? 'stdio' : 'streamable-http',
        url: masked ? '' : (config.url ?? ''),
        command: config.command ?? '',
        args: JSON.stringify(config.args ?? [], null, 2),
        cwd: config.cwd ?? '',
        timeout: String(config.toolCallTimeoutMs ?? 180000),
        enabled: config.enabled !== false,
        reconnectEnabled: reconnect.enabled !== false,
        initialDelayMs: String(reconnect.initialDelayMs ?? 500),
        maxDelayMs: String(reconnect.maxDelayMs ?? 30000),
        maxAttempts: String(reconnect.maxAttempts ?? 10),
        failOnStartupError: advanced.failOnStartupError === true,
        maxInstructionBytes: String(advanced.maxInstructionBytes ?? 32768),
      };
    }

    function EditPanel({ t, mode, server, manualApp, detectedApp, onClose, onSaved }) {
      const [form, setForm] = React.useState(emptyForm);
      const [config, setConfig] = React.useState(undefined);
      const [clear, setClear] = React.useState({ headers: false, env: false });
      const [advancedOpen, setAdvancedOpen] = React.useState(false);
      const [appName, setAppName] = React.useState(typeof manualApp === 'string' ? manualApp : '');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const drawerRef = React.useRef(null);

      // 抽屉开在视口内，不再需要把面板滚进视野；只把焦点放到第一个可编辑控件上。
      React.useEffect(() => {
        const node = drawerRef.current;
        if (node === null) return;
        if (typeof node.focus === 'function') node.focus({ preventScroll: true });
        const first = node.querySelector('input, textarea');
        if (first !== null && typeof first.focus === 'function') first.focus({ preventScroll: true });
      }, []);

      const serverKey = server?.id ?? server?.serverName;

      React.useEffect(() => {
        if (mode !== 'edit' || !serverKey) return;
        let active = true;
        api.action('config', { server: serverKey })
          .then((result) => {
            if (!active) return;
            setConfig(result);
            setForm(formFromConfig(result));
          })
          .catch((failure) => active && setError(String(failure?.message ?? failure)));
        return () => { active = false; };
      }, [mode, serverKey]);

      const update = (field) => (event) => {
        const value = event?.target?.type === 'checkbox' ? event.target.checked : event.target.value;
        setForm((previous) => ({ ...previous, [field]: value }));
      };

      const submit = async () => {
        setBusy(true);
        setError('');
        try {
          const isAdd = mode === 'add';
          const transport = form.transport;
          const timeout = Number.parseInt(String(form.timeout || '180000'), 10);
          const toolCallTimeoutMs = Number.isFinite(timeout) && timeout >= 1000 ? timeout : 180000;
          const advanced = advancedChanges(form);
          const parseJson = (label, text) => {
            const trimmed = String(text ?? '').trim();
            if (trimmed === '') return undefined;
            try {
              return JSON.parse(trimmed);
            } catch (failure) {
              throw new Error(format(t, 'form.invalidJson', { message: `${label}: ${failure.message}` }));
            }
          };

          if (isAdd) {
            const params = {
              serverName: form.serverName.trim(),
              transport,
              enabled: form.enabled !== false,
              persist: true,
              toolCallTimeoutMs,
              ...advanced,
            };
            if (transport === 'streamable-http') {
              params.url = form.url.trim();
              const headers = parseJson(t('form.headers'), form.headers);
              if (headers !== undefined) params.headers = headers;
            } else {
              params.command = form.command.trim();
              const args = parseJson(t('form.args'), form.args);
              if (args !== undefined) params.args = args.map(String);
              const env = parseJson(t('form.env'), form.env);
              if (env !== undefined) params.env = env;
              if (form.cwd.trim() !== '') params.cwd = form.cwd.trim();
            }
            await api.action('add', params);
            onSaved(format(t, 'notice.serverAdded', { name: params.serverName }));
          } else {
            const changes = {
              toolCallTimeoutMs,
              ...advanced,
              ...(clear.headers ? { deleteHeaders: true } : {}),
              ...(clear.env ? { deleteEnv: true } : {}),
            };
            if (transport === 'streamable-http') {
              // urlMasked 时 URL 输入框留空 = 保持原值，不要把掩码串写回。
              if (form.url.trim() !== '') changes.url = form.url.trim();
              const headers = parseJson(t('form.headers'), form.headers);
              if (headers !== undefined) changes.headers = headers;
            } else {
              if (form.command.trim() !== '') changes.command = form.command.trim();
              const args = parseJson(t('form.args'), form.args);
              if (args !== undefined) changes.args = args.map(String);
              const env = parseJson(t('form.env'), form.env);
              if (env !== undefined) changes.env = env;
              if (form.cwd.trim() !== '') changes.cwd = form.cwd.trim();
            }
            const result = await api.action('update', { server: serverKey, changes });
            // 应用归类存在 prefs（不是连接配置）：update 成功后再写 patchPrefs.app。
            const nextApp = appName.trim() === '' ? null : appName.trim().slice(0, APP_NAME_LIMIT);
            try {
              await api.action('patchPrefs', { server: serverKey, patch: { app: nextApp } });
            } catch (failure) {
              setError(format(t, 'apps.appSaveFailed', { message: String(failure?.message ?? failure) }));
              return;
            }
            onSaved(
              result?.warning ?? format(t, 'notice.serverUpdated', { name: server?.serverName ?? '' }),
              result?.warning ? 'warn' : 'ok',
            );
          }
          onClose();
        } catch (failure) {
          setError(format(t, 'form.saveFailed', { message: String(failure?.message ?? failure) }));
        } finally {
          setBusy(false);
        }
      };

      const isHttp = form.transport === 'streamable-http';
      const secretKeys = config ? (isHttp ? config.headerKeys : config.envKeys) : [];
      const secretHint = Array.isArray(secretKeys) && secretKeys.length > 0
        ? format(t, 'form.existingSecrets', { keys: secretKeys.join(', ') })
        : t('form.noExistingSecrets');
      const urlMasked = mode === 'edit' && config?.urlMasked === true;

      const title = mode === 'add'
        ? t('form.addTitle')
        : format(t, 'form.editTitle', { name: server?.serverName ?? '' });
      const contextParts = [];
      if (mode === 'edit') {
        const origin = String(server?.origin ?? '');
        if (['profile', 'managed', 'market'].includes(origin)) contextParts.push(t(`origin.${origin}`));
        if (server?.transport) contextParts.push(String(server.transport));
        contextParts.push(format(t, 'toolCount', { count: server?.toolCount ?? 0 }));
      }

      return h('div', {
        className: 'mcpmm-overlay', style: styles.overlaySide, role: 'presentation',
        // 点遮罩关闭：抽屉外面随便点都不该把改了一半的内容留在屏上。
        onClick: (event) => { if (event.target === event.currentTarget) onClose(); },
      },
      h('div', {
        ref: drawerRef,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        tabIndex: -1,
        className: 'mcpmm-drawer mcpmm-side', style: styles.sideDrawer,
        onKeyDown: (event) => {
          if (event?.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        },
      },
      h('div', { style: styles.sideHead },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' } },
          h('h4', { style: styles.panelTitle }, title),
          contextParts.length > 0
            ? h('p', { style: { ...styles.hint, margin: '0' } }, contextParts.join(' · '))
            : null),
        h('button', {
          type: 'button', className: 'mcpmm-btn', style: styles.iconButton,
          onClick: onClose, 'aria-label': t('drawer.close'), title: t('drawer.close'),
        }, '✕')),
      h('div', { style: styles.sideBody },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '11px' } },
          mode === 'add'
            ? h(Field, { label: t('form.serverName'), hint: t('form.serverNameHint') },
              h('input', { className: 'mcpmm-input', style: styles.input, value: form.serverName, 'aria-label': t('form.serverName'), onChange: update('serverName'), placeholder: 'my-server' }))
            : null,
          h(Field, { label: t('form.transport') },
            h('select', { className: 'mcpmm-input', style: styles.input, value: form.transport, onChange: update('transport'), disabled: mode === 'edit', 'aria-label': t('form.transport') },
              h('option', { value: 'streamable-http' }, 'streamable-http'),
              h('option', { value: 'stdio' }, 'stdio')))),
        mode === 'edit'
          ? h(Field, {
            label: t('form.app'),
            hint: format(t, 'form.appHint', { name: String(detectedApp ?? server?.serverName ?? '') }),
          },
          h('input', {
            className: 'mcpmm-input', style: styles.input,
            value: appName,
            'aria-label': t('form.app'),
            placeholder: t('form.appPlaceholder'),
            onChange: (event) => setAppName(event.target.value),
          }))
          : null,
        isHttp
          ? h(Field, { label: t('form.url'), hint: urlMasked ? t('form.urlMaskedHint') : undefined },
            h('input', {
              className: 'mcpmm-input', style: styles.input,
              value: form.url,
              'aria-label': t('form.url'),
              onChange: update('url'),
              placeholder: urlMasked ? '' : 'https://example.com/mcp',
            }))
          : h('div', null,
            h(Field, { label: t('form.command') },
              h('input', { className: 'mcpmm-input', style: styles.input, value: form.command, 'aria-label': t('form.command'), onChange: update('command'), placeholder: 'npx' })),
            h(Field, { label: t('form.cwd') },
              h('input', { className: 'mcpmm-input', style: styles.input, value: form.cwd, 'aria-label': t('form.cwd'), onChange: update('cwd'), placeholder: '/path/to/workdir' }))),
        h('div', { style: styles.fieldRow },
          h(Field, { label: t('form.timeout') },
            h('input', { className: 'mcpmm-input', style: styles.input, type: 'number', min: 1000, value: form.timeout, 'aria-label': t('form.timeout'), onChange: update('timeout') }))),
        isHttp
          ? h(Field, { label: t('form.headers'), hint: `${t('form.headersHint')} ${secretHint}` },
            h('textarea', { style: { ...styles.textarea, minHeight: '56px' }, value: form.headers, 'aria-label': t('form.headers'), onChange: update('headers'), placeholder: '{"Authorization": "Bearer ..."}' }))
          : h('div', null,
            h(Field, { label: t('form.args') },
              h('textarea', { style: { ...styles.textarea, minHeight: '56px' }, value: form.args, 'aria-label': t('form.args'), onChange: update('args') })),
            h(Field, { label: t('form.env'), hint: `${t('form.envHint')} ${secretHint}` },
              h('textarea', { style: { ...styles.textarea, minHeight: '56px' }, value: form.env, 'aria-label': t('form.env'), onChange: update('env'), placeholder: '{"API_KEY": "..." }'}))),
        mode === 'edit' && config?.hasHeaders
          ? h('label', { style: styles.candidate },
            h('input', { type: 'checkbox', checked: clear.headers, onChange: (event) => setClear((previous) => ({ ...previous, headers: event.target.checked })) }),
            t('form.clearHeaders'))
          : null,
        mode === 'edit' && config?.hasEnv
          ? h('label', { style: styles.candidate },
            h('input', { type: 'checkbox', checked: clear.env, onChange: (event) => setClear((previous) => ({ ...previous, env: event.target.checked })) }),
            t('form.clearEnv'))
          : null,
        mode === 'add'
          ? h('label', { style: { ...styles.candidate, marginTop: '2px' } },
            h('input', { type: 'checkbox', checked: form.enabled !== false, onChange: update('enabled') }),
            t('form.enabled'))
          : null,
        h(AdvancedFields, { t, form, update, open: advancedOpen, onToggle: () => setAdvancedOpen((value) => !value) }),
        error ? h('p', { style: styles.error }, error) : null),
      h('div', { style: styles.sideFoot },
        h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: onClose, disabled: busy }, t('cancel')),
        h('button', { type: 'button', className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton, onClick: submit, disabled: busy }, busy ? t('saving') : t('save')))));
    }

    // ── 导入面板 ────────────────────────────────────────────────────────────

    function ImportPanel({ t, onClose, onImported }) {
      const [json, setJson] = React.useState('');
      const [filePath, setFilePath] = React.useState('');
      const [scan, setScan] = React.useState(undefined);
      const [scanning, setScanning] = React.useState(false);
      const [selected, setSelected] = React.useState({});
      const [preview, setPreview] = React.useState(undefined);
      const [conflictAction, setConflictAction] = React.useState('skip');
      const [importEnabled, setImportEnabled] = React.useState(true);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [message, setMessage] = React.useState('');

      const runScan = async () => {
        setScanning(true);
        setError('');
        try {
          const result = await api.action('scan', {});
          setScan(result);
          const next = {};
          for (const candidate of result?.candidates ?? []) {
            next[`${candidate.file}\u0000${candidate.serverName}`] = candidate.conflict !== true;
          }
          setSelected(next);
        } catch (failure) {
          setError(format(t, 'importer.scanFailed', { message: String(failure?.message ?? failure) }));
        } finally {
          setScanning(false);
        }
      };

      const doPreview = async () => {
        setBusy(true);
        setError('');
        setMessage('');
        try {
          if (json.trim() !== '') {
            const result = await api.action('import', { json, apply: false });
            setPreview({ kind: 'paste', result });
            setMessage(format(t, 'importer.previewResult', { count: result?.records?.length ?? 0 }));
            return;
          }
          if (filePath.trim() !== '') {
            const result = await api.action('import', { file: filePath.trim(), apply: false });
            setPreview({ kind: 'file', result });
            setMessage(format(t, 'importer.previewResult', { count: result?.records?.length ?? 0 }));
            return;
          }
          const groups = groupByFile(scan, selected);
          if (groups.length === 0) throw new Error(t('importer.needSource'));
          const results = [];
          for (const group of groups) {
            const result = await api.action('import', { file: group.file, servers: group.servers, apply: false });
            results.push({ group, result });
          }
          setPreview({ kind: 'scan', results });
          const count = results.reduce((sum, item) => sum + (item.result?.records?.length ?? 0), 0);
          setMessage(format(t, 'importer.previewResult', { count }));
        } catch (failure) {
          setError(format(t, 'importer.previewFailed', { message: String(failure?.message ?? failure) }));
        } finally {
          setBusy(false);
        }
      };

      const doImport = async () => {
        setBusy(true);
        setError('');
        try {
          if (json.trim() !== '') {
            const result = await api.action('import', { json, apply: true, onConflict: conflictAction, enabled: importEnabled });
            onImported(format(t, 'importer.result', { count: result?.imported?.length ?? 0, failed: result?.errors?.length ?? 0 }));
            onClose();
            return;
          }
          if (filePath.trim() !== '') {
            const result = await api.action('import', {
              file: filePath.trim(), apply: true, onConflict: conflictAction, enabled: importEnabled,
            });
            onImported(format(t, 'importer.result', { count: result?.imported?.length ?? 0, failed: result?.errors?.length ?? 0 }));
            onClose();
            return;
          }
          const groups = groupByFile(scan, selected);
          if (groups.length === 0) throw new Error(t('importer.needSource'));
          let imported = 0;
          let failed = 0;
          for (const group of groups) {
            const result = await api.action('import', {
              file: group.file, servers: group.servers, apply: true, onConflict: conflictAction, enabled: importEnabled,
            });
            imported += result?.imported?.length ?? 0;
            failed += result?.errors?.length ?? 0;
          }
          onImported(format(t, 'importer.result', { count: imported, failed }));
          onClose();
        } catch (failure) {
          setError(format(t, 'importer.importFailed', { message: String(failure?.message ?? failure) }));
        } finally {
          setBusy(false);
        }
      };

      const candidates = scan?.candidates ?? [];
      const sources = scan?.sources ?? [];
      const selectedCount = Object.values(selected).filter(Boolean).length;

      return h('div', { className: 'mcpmm-card mcpmm-panel', style: styles.panel },
        h('h4', { style: styles.panelTitle }, t('importer.title')),
        h(Field, { label: t('importer.pasteLabel'), hint: t('importer.pasteHint') },
          h('textarea', {
            style: { ...styles.textarea, minHeight: '90px' },
            value: json,
            'aria-label': t('importer.pasteLabel'),
            onChange: (event) => setJson(event.target.value),
            placeholder: '{"mcpServers": {"github": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"]}}}',
          })),
        h(Field, { label: t('importer.fileLabel'), hint: t('importer.fileHint') },
          h('input', {
            className: 'mcpmm-input', style: styles.input,
            value: filePath,
            'aria-label': t('importer.fileLabel'),
            placeholder: t('importer.filePlaceholder'),
            onChange: (event) => setFilePath(event.target.value),
          })),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: runScan, disabled: scanning || busy }, scanning ? t('importer.scanning') : t('importer.scan')),
          scan ? h('span', { style: styles.hint }, format(t, 'importer.sources', { count: sources.length })) : h('span', { style: styles.hint }, t('importer.noScan'))),
        sources.length > 0
          ? h('div', { style: styles.candidateList },
            sources.map((source) => h('div', { key: String(source.file), style: styles.candidate },
              h('button', {
                type: 'button',
                className: 'mcpmm-link', style: styles.link,
                title: String(source.file ?? ''),
                onClick: () => setFilePath(String(source.file ?? '')),
              }, h('span', null, `[${source.clientName ?? source.client ?? ''}] ${source.file ?? ''}`)),
              h('span', { style: styles.hint }, t('importer.useSource')))))
          : null,
        candidates.length > 0
          ? h('div', null,
            h('div', { style: styles.label }, `${t('importer.candidates')} · ${format(t, 'importer.selected', { count: selectedCount })}`),
            h('div', { style: styles.candidateList },
              candidates.map((candidate) => {
                const key = `${candidate.file}\u0000${candidate.serverName}`;
                return h('label', { key, style: styles.candidate, title: candidate.file },
                  h('input', {
                    type: 'checkbox',
                    checked: selected[key] === true,
                    onChange: (event) => setSelected((previous) => ({ ...previous, [key]: event.target.checked })),
                  }),
                  h('span', null, `[${candidate.clientName}] ${candidate.serverName}`),
                  candidate.conflict ? h(Tag, { title: t('duplicateHint') }, t('importer.conflict')) : null,
                  h('span', { style: styles.hint }, `${candidate.transport}${candidate.error ? ` · ${candidate.error}` : ''}`));
              })))
          : null,
        preview
          ? h('div', null,
            h('div', { style: styles.label }, t('importer.previewTitle')),
            h('pre', { style: styles.code }, JSON.stringify(preview, null, 2).slice(0, 4000)))
          : null,
        message ? h('p', { style: styles.hint }, message) : null,
        error ? h('p', { style: styles.error }, error) : null,
        h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: styles.label }, t('importer.onConflict')),
          h('select', { className: 'mcpmm-input', style: styles.input, value: conflictAction, onChange: (event) => setConflictAction(event.target.value), 'aria-label': t('importer.onConflict') },
            h('option', { value: 'skip' }, t('importer.conflictSkip')),
            h('option', { value: 'overwrite' }, t('importer.conflictOverwrite')),
            h('option', { value: 'rename' }, t('importer.conflictRename'))),
          h('label', { style: styles.candidate },
            h('input', { type: 'checkbox', checked: importEnabled, onChange: (event) => setImportEnabled(event.target.checked) }),
            t('importer.importEnabled'))),
        h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: onClose, disabled: busy }, t('cancel')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: doPreview, disabled: busy }, t('importer.preview')),
          h('button', { type: 'button', className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton, onClick: doImport, disabled: busy }, busy ? t('importer.importing') : t('importer.confirm'))));
    }

    function groupByFile(scan, selected) {
      const groups = new Map();
      for (const candidate of scan?.candidates ?? []) {
        const key = `${candidate.file}\u0000${candidate.serverName}`;
        if (selected[key] !== true) continue;
        const list = groups.get(candidate.file) ?? [];
        list.push(candidate.serverName);
        groups.set(candidate.file, list);
      }
      return [...groups.entries()].map(([file, servers]) => ({ file, servers }));
    }

    // ── 导出面板 ────────────────────────────────────────────────────────────

    const SNIPPET_TARGETS = [
      ['dsh-patch', 'DSH patch'],
      ['cursor', 'Cursor / Claude Desktop'],
      ['vscode', 'VS Code'],
      ['claude-code', 'Claude Code'],
      ['codex', 'Codex'],
    ];

    function ExportPanel({ t, onClose }) {
      const [result, setResult] = React.useState(undefined);
      const [busy, setBusy] = React.useState(false);
      const [copied, setCopied] = React.useState(false);
      const [error, setError] = React.useState('');
      const [includeProfile, setIncludeProfile] = React.useState(false);
      const [activeFormat, setActiveFormat] = React.useState('');
      const [snippetTarget, setSnippetTarget] = React.useState('cursor');

      const run = async (format, nextTarget) => {
        setBusy(true);
        setError('');
        setActiveFormat(format);
        try {
          let value;
          if (format === 'snippet') {
            const target = nextTarget ?? snippetTarget;
            setSnippetTarget(target);
            value = await api.action('snippet', { target, redact: true });
          } else {
            const params = { format };
            if (format === 'patch') params.includeProfile = includeProfile === true;
            value = await api.action('export', params);
          }
          setResult(value);
        } catch (failure) {
          setError(format(t, 'exporter.failed', { message: String(failure?.message ?? failure) }));
        } finally {
          setBusy(false);
        }
      };

      const download = () => {
        try {
          const content = String(result?.content ?? '');
          const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
          const href = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          const active = result?.format ?? activeFormat;
          const ext = active === 'json' ? 'json'
            : active === 'markdown' || active === 'diagnostics' ? 'md'
              : active === 'snippet' ? 'txt' : 'yml';
          anchor.href = href;
          anchor.download = `mcp-manager-export.${ext}`;
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(href), 1000);
        } catch (failure) {
          setError(format(t, 'exporter.failed', { message: String(failure?.message ?? failure) }));
        }
      };

      const copy = async () => {
        try {
          await copyText(result?.content ?? '');
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch (failure) {
          setError(format(t, 'exporter.failed', { message: String(failure?.message ?? failure) }));
        }
      };

      const formats = [
        { format: 'patch', label: t('exporter.patch') },
        { format: 'json', label: t('exporter.json') },
        { format: 'markdown', label: t('exporter.markdown') },
        { format: 'diagnostics', label: t('exporter.diagnostics') },
        { format: 'snippet', label: t('exporter.snippet') },
      ];

      return h('div', { className: 'mcpmm-card mcpmm-panel', style: styles.panel },
        h('h4', { style: styles.panelTitle }, t('exporter.title')),
        h('div', { style: styles.healthRow },
          formats.map((item) => h('button', {
            key: item.format,
            type: 'button',
            className: 'mcpmm-btn', style: styles.button,
            onClick: () => run(item.format),
            disabled: busy,
          }, item.label))),
        activeFormat === 'snippet'
          ? h('div', { style: styles.healthRow },
            h('span', { style: styles.label }, t('exporter.snippetTarget')),
            h('div', { style: styles.segmented, role: 'group', 'aria-label': t('exporter.snippetTarget') },
              SNIPPET_TARGETS.map(([value, label]) => h('button', {
                key: value,
                type: 'button',
                'aria-pressed': snippetTarget === value,
                className: 'mcpmm-btn', style: styles.button,
                onClick: () => run('snippet', value),
                disabled: busy,
              }, label))),
            h('span', { style: styles.hint }, t('exporter.snippetHint')))
          : null,
        h('div', { style: styles.scopeRow },
          h('span', { style: styles.label }, t('exporter.scope')),
          h('label', { style: styles.candidate },
            h('input', {
              type: 'radio',
              name: 'mcp-manager-export-scope',
              checked: includeProfile === false,
              onChange: () => setIncludeProfile(false),
            }),
            t('exporter.scopeManaged')),
          h('label', { style: styles.candidate },
            h('input', {
              type: 'radio',
              name: 'mcp-manager-export-scope',
              checked: includeProfile === true,
              onChange: () => setIncludeProfile(true),
            }),
            t('exporter.scopeAll'))),
        h('p', { style: styles.hint }, t('exporter.scopeHint')),
        result
          ? h('div', null,
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
              h('span', { style: styles.label }, `${result.format ?? result.label ?? activeFormat} · ${result.recordCount ?? 0}`),
              h('div', { style: { display: 'flex', gap: '8px' } },
                h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: download }, t('exporter.download')),
                h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: copy }, copied ? t('exporter.copied') : t('exporter.copy')))),
            h('pre', { style: styles.code }, String(result.content ?? '')),
            result.warnings?.length
              ? h('div', null,
                h('div', { style: styles.label }, t('exporter.warnings')),
                result.warnings.map((warning, index) => h('p', { key: index, style: styles.hint }, `- ${warning}`)))
              : null)
          : null,
        error ? h('p', { style: styles.error }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: onClose, disabled: busy }, t('close'))));
    }

    // ── 体检（v0.5）─────────────────────────────────────────────────────────

    const SEVERITY_COLOR = {
      error: 'var(--dsw-alias-state-error-primary, #d0563b)',
      warn: 'var(--dsw-alias-state-warn-primary, #d08b24)',
      // 主题里没有 label-tertiary：提示级用 idle（中性状态色），避免退回写死灰度。
      info: 'var(--dsw-alias-state-idle-primary, #8a8f98)',
    };

    function DoctorPanel({ t, onClose, onLocate }) {
      const [report, setReport] = React.useState(null);
      const [busy, setBusy] = React.useState(true);
      const [error, setError] = React.useState('');
      const [filter, setFilter] = React.useState('');
      const [copied, setCopied] = React.useState(false);
      const mounted = React.useRef(true);
      React.useEffect(() => () => { mounted.current = false; }, []);

      const run = async () => {
        setBusy(true);
        setError('');
        try {
          const result = await api.action('doctor', {});
          if (mounted.current) setReport(result ?? null);
        } catch (failure) {
          if (mounted.current) setError(format(t, 'doctor.failed', { message: String(failure?.message ?? failure) }));
        } finally {
          if (mounted.current) setBusy(false);
        }
      };

      React.useEffect(() => { run(); }, []);

      const findings = Array.isArray(report?.findings) ? report.findings : [];
      const counts = { error: 0, warn: 0, info: 0 };
      for (const finding of findings) counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
      const visible = filter === '' ? findings : findings.filter((finding) => finding.severity === filter);
      const summaryText = format(t, 'doctor.summary', {
        error: counts.error,
        warn: counts.warn,
        info: counts.info,
        servers: report?.summary?.servers ?? 0,
      });

      const copyReport = async () => {
        const lines = [summaryText];
        for (const finding of findings) {
          lines.push('');
          lines.push(`[${t(`doctor.severity.${finding.severity}`)}] ${finding.serverName ? `${finding.serverName} · ` : ''}${finding.title}`);
          if (finding.detail) lines.push(`  ${finding.detail}`);
          if (finding.fix) lines.push(`  ${format(t, 'doctor.fix', { fix: finding.fix })}`);
        }
        try {
          await copyText(lines.join('\n'));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* 剪贴板不可用时忽略 */
        }
      };

      return h('div', { className: 'mcpmm-card mcpmm-panel', style: styles.panel },
        h('div', { style: styles.healthRow },
          h('h4', { style: styles.panelTitle }, t('doctor.title')),
          h('span', { style: styles.healthSpacer }),
          report !== null ? h('span', { style: styles.hint }, summaryText) : null),
        h('div', { style: styles.healthRow },
          h('div', { style: styles.segmented, role: 'group', 'aria-label': t('doctor.title') },
            ['', 'error', 'warn', 'info'].map((key) => h('button', {
              key: key === '' ? 'all' : key,
              type: 'button',
              'aria-pressed': filter === key,
              className: 'mcpmm-btn',
              style: styles.button,
              onClick: () => setFilter(key),
            }, key === '' ? t('doctor.filterAll') : `${t(`doctor.severity.${key}`)} ${counts[key]}`))),
          h('span', { style: styles.healthSpacer }),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: run, disabled: busy }, busy ? t('doctor.checking') : t('doctor.rerun')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: copyReport, disabled: findings.length === 0 }, copied ? t('doctor.copied') : t('doctor.copy'))),
        error !== '' ? h('p', { style: styles.error }, error) : null,
        report === null && busy ? h('p', { style: styles.hint }, t('doctor.checking')) : null,
        report !== null && findings.length === 0 ? h('p', { style: styles.ok }, t('doctor.clean')) : null,
        findings.length > 0 && visible.length === 0 ? h('p', { style: styles.hint }, t('doctor.emptyFilter')) : null,
        visible.length > 0
          ? h('div', { style: styles.findingList },
            visible.map((finding, index) => h('div', {
              key: `${finding.code}-${finding.serverName ?? ''}-${index}`,
              style: styles.findingRow,
            },
              h('div', { style: styles.healthRow },
                h('span', { style: { ...styles.severityBadge, color: SEVERITY_COLOR[finding.severity] ?? SEVERITY_COLOR.info } },
                  t(`doctor.severity.${finding.severity}`)),
                finding.serverName ? h(Tag, { title: finding.serverName }, finding.serverName) : null,
                h('span', { style: styles.findingTitle }, String(finding.title ?? '')),
                finding.serverName && typeof onLocate === 'function'
                  ? h('button', {
                    type: 'button',
                    className: 'mcpmm-link',
                    style: { ...styles.link, flex: 'none' },
                    onClick: () => onLocate(finding.serverName),
                  }, t('doctor.locate'))
                  : null),
              finding.detail ? h('p', { style: styles.findingDetail }, String(finding.detail)) : null,
              finding.fix ? h('p', { style: styles.findingFix }, format(t, 'doctor.fix', { fix: finding.fix })) : null)))
          : null,
        h('p', { style: styles.hint }, t('doctor.hint')),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: onClose }, t('close'))));
    }

    // ── 应用组卡（v0.4）─────────────────────────────────────────────────────

    /** 标签的可读文案：`category:企业数据` → `分类·企业数据`。 */
    function tagLabel(t, tag) {
      const index = String(tag).indexOf(':');
      if (index < 0) return `#${tag}`;
      const kind = String(tag).slice(0, index);
      const value = String(tag).slice(index + 1);
      if (kind === 'origin') return `${t('filter.origin')}·${t('origin.' + value)}`;
      if (kind === 'category' || kind === 'vendor' || kind === 'domain' || kind === 'owner') return `${t('tagHint.' + kind)}·${value}`;
      return value;
    }

    /** 手动授权：写入本机 0600 凭据文件，并立即注入到 loader 条目。 */
    function AuthPanel({ t, server, onChanged }) {
      const auth = server?.auth ?? { configured: false };
      const inline = Array.isArray(server?.authInline) ? server.authInline : [];
      const initialMode = auth.kind === 'env' ? 'env' : auth.header === 'X-Api-Key' || auth.header === 'X-API-Key' ? 'apiKey' : 'bearer';
      const [mode, setMode] = React.useState(initialMode);
      const [header, setHeader] = React.useState(auth.header ?? 'Authorization');
      const [scheme, setScheme] = React.useState(auth.scheme ?? 'Bearer ');
      const [name, setName] = React.useState(auth.name ?? 'API_KEY');
      const [value, setValue] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState('');
      const [error, setError] = React.useState('');
      const [flowId, setFlowId] = React.useState('');
      const [flowState, setFlowState] = React.useState('');
      const [flowError, setFlowError] = React.useState('');
      const [authorizeUrl, setAuthorizeUrl] = React.useState('');
      const isEnv = mode === 'env';
      const canOauth = auth.oauthSupported === true;
      const [manualOpen, setManualOpen] = React.useState(!canOauth && auth.configured !== true);
      // 授权/保存成功到「工具真的拉回来」之间有几秒空档（重建连接 + 探针），
      // 这里用轮询 + 转圈把这段过程显式化，避免看起来像卡住。
      const [syncing, setSyncing] = React.useState(false);
      const [syncTick, setSyncTick] = React.useState(0);
      const syncBase = React.useRef(null);
      const syncStart = React.useRef(0);

      function toolCountOf() {
        return Array.isArray(server?.tools)
          ? server.tools.length
          : (typeof server?.toolCount === 'number' ? server.toolCount : 0);
      }

      function beginSync() {
        syncBase.current = { tools: toolCountOf() };
        syncStart.current = Date.now();
        setSyncing(true);
        setSyncTick(0);
      }

      function changeMode(next) {
        setMode(next);
        setMessage('');
        setError('');
        if (next === 'bearer') { setHeader('Authorization'); setScheme('Bearer '); }
        else if (next === 'apiKey') { setHeader('X-Api-Key'); setScheme(''); }
      }

      React.useEffect(() => {
        if (message === '') return undefined;
        const timer = setTimeout(() => setMessage(''), 8000);
        return () => clearTimeout(timer);
      }, [message]);

      React.useEffect(() => {
        if (!syncing) return undefined;
        const timer = setTimeout(() => {
          const elapsed = Date.now() - syncStart.current;
          const toolsNow = toolCountOf();
          const base = syncBase.current?.tools ?? 0;
          // 工具真的到位：立刻结束（但至少转 1.2s，避免一闪而过看不见）
          if (toolsNow > base && elapsed >= 1200) {
            setSyncing(false);
            syncBase.current = null;
            return;
          }
          // 6 秒还没结果就停：可能是服务本身不提供工具，或连接失败
          if (elapsed >= 6000) {
            setSyncing(false);
            syncBase.current = null;
            if (toolsNow === 0) setMessage(t('auth.syncSlow'));
            return;
          }
          onChanged?.();
          setSyncTick((n) => n + 1);
        }, 1200);
        return () => clearTimeout(timer);
      }, [syncing, syncTick, server?.toolCount, server?.tools]);

      async function startOauth() {
        setBusy(true);
        setError('');
        setFlowError('');
        setMessage('');
        try {
          const result = await api.action('oauthStart', {
            server: server.serverName,
            // 回调页据此自动跳回 DSH，省掉「切回应用」这一步
            origin: window.location.origin,
          });
          setFlowId(result?.flowId ?? '');
          setAuthorizeUrl(result?.authorizeUrl ?? '');
          setFlowState('pending');
        } catch (err) {
          setError(String(err?.message ?? err));
          setFlowState('');
        } finally {
          setBusy(false);
        }
      }

      async function cancelOauth() {
        const id = flowId;
        setFlowState('');
        setFlowId('');
        setMessage(t('auth.oauthCancelled'));
        if (id !== '') {
          try { await api.action('oauthCancel', { flowId: id }); } catch { /* 已经结束 */ }
        }
      }

      React.useEffect(() => {
        if (flowState !== 'pending' || flowId === '') return undefined;
        let alive = true;
        const timer = setInterval(async () => {
          try {
            const result = await api.action('oauthStatus', { flowId });
            if (!alive) return;
            if (result?.status === 'done') {
              setFlowState('done');
              setFlowId('');
              const applied = result.applied;
              if (applied?.applied === false) {
                setError(`${t('auth.failed')}：${applied.error ?? ''}`);
              } else {
                setMessage(applied?.runtimeOnly === true ? t('auth.savedRuntime') : t('auth.oauthDone'));
                beginSync();
              }
              onChanged?.();
            } else if (result?.status === 'failed' || result?.status === 'unknown') {
              setFlowState('failed');
              setFlowId('');
              setFlowError(result?.error ?? '');
            }
          } catch {
            /* 轮询失败不打断，下一轮再试 */
          }
        }, 1200);
        return () => { alive = false; clearInterval(timer); };
      }, [flowState, flowId]);

      async function save() {
        if (value.trim() === '') { setError(t('auth.needValue')); return; }
        setBusy(true);
        setError('');
        setMessage('');
        try {
          const result = await api.action('authSet', {
            server: server.serverName,
            auth: isEnv
              ? { kind: 'env', name: name.trim(), value }
              : { kind: 'header', header: header.trim() || 'Authorization', scheme: mode === 'bearer' ? scheme : '', value },
          });
          if (result?.applied === false) {
            setError(`${t('auth.failed')}：${result.error ?? ''}`);
          } else {
            setMessage(result?.runtimeOnly === true ? t('auth.savedRuntime') : t('auth.savedPersisted'));
            beginSync();
          }
          setValue('');
          onChanged?.();
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      }

      async function clear() {
        setBusy(true);
        setError('');
        setMessage('');
        try {
          const result = await api.action('authClear', { server: server.serverName });
          if (result?.applied === false) setError(`${t('auth.failed')}：${result.error ?? ''}`);
          else setMessage(t('auth.cleared'));
          onChanged?.();
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      }

      // 令牌新鲜度与续期状态都由 host 判定（与后台续期同源），这里只负责说清楚
      const freshness = auth.freshness ?? { state: 'none' };
      const refreshState = auth.refresh?.state ?? 'idle';
      const autoRenewing = refreshState === 'refreshing';
      const autoRenewFailed = refreshState === 'failed';
      const expired = freshness.state === 'expired';

      const expiresText = (() => {
        if (auth.kind !== 'oauth' || !auth.expiresAt) return '';
        try {
          return `${t('auth.oauthExpires')} ${new Date(auth.expiresAt).toLocaleString()}`;
        } catch {
          return '';
        }
      })();
      const statusText = auth.configured === true
        ? auth.kind === 'oauth'
          ? `${t(expired ? 'auth.expiredShort' : 'auth.configured')} · OAuth${expiresText !== '' ? ` · ${expiresText}` : ''} · ${auth.masked}`
          : `${t('auth.configured')} · ${auth.kind === 'env' ? auth.name : `${auth.header}${auth.scheme ? ` / ${auth.scheme.trim()}` : ''}`} · ${auth.masked}`
        : t('auth.notConfigured');

      let autoRenewHint = '';
      if (auth.configured === true && auth.kind === 'oauth') {
        if (autoRenewFailed) autoRenewHint = t('auth.renewFailed').replace('{error}', auth.refresh?.error ?? '');
        else if (autoRenewing) autoRenewHint = expired ? t('auth.renewingExpired') : t('auth.renewing');
        else if (expired) autoRenewHint = freshness.refreshable === true ? t('auth.renewingExpired') : t('auth.expiredNoRefresh');
        else if (freshness.state === 'expiring') autoRenewHint = t('auth.expiringSoon');
      }

      // 服务端在 401 里说 invalid_token：多半是 scope 不够或 token 被吊销，直接引导重新授权
      const lastProbeError = String(server?.lastProbe?.error ?? '');
      const credentialRejected = auth.configured === true && /\b401\b|invalid_token/i.test(lastProbeError);
      // 探针 401 且根本没配凭据：说明这个服务需要授权，先把话说清楚
      const credentialMissing = auth.configured !== true && /\b401\b|unauthorized|invalid_token/i.test(lastProbeError);

      // 授权服务器签发的 scope 与资源端要求不一致时，把两边都摆出来——
      // 这种 401 重签一百次也没用，得让服务端放行或手工换 token。
      const scopeInfo = auth.scopeInfo;
      const scopeMismatch = auth.configured === true
        && typeof scopeInfo?.granted === 'string' && scopeInfo.granted !== ''
        && typeof scopeInfo?.required === 'string' && scopeInfo.required !== ''
        && !scopeInfo.granted.split(/\s+/).some((item) => scopeInfo.required.split(/\s+/).includes(item));
      const scopeMismatchText = scopeMismatch
        ? t('auth.scopeMismatch').replace('{granted}', scopeInfo.granted).replace('{required}', scopeInfo.required)
        : '';

      const oauthBlock = canOauth
        ? h('div', { style: styles.oauthBox },
          flowState === 'pending'
            ? h('div', { style: styles.oauthActionRow },
              h('span', { style: styles.oauthWaiting }, t('auth.oauthWaiting')),
              authorizeUrl !== ''
                ? h('a', { style: styles.link, href: authorizeUrl, target: '_blank', rel: 'noreferrer' }, t('auth.oauthReopen'))
                : null,
              h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: cancelOauth }, t('auth.oauthCancel')))
            : h('div', { style: styles.oauthActionRow },
              h('button', {
                type: 'button',
                className: 'mcpmm-btn mcpmm-btn--primary',
                style: styles.oauthButton,
                disabled: busy,
                onClick: startOauth,
              }, busy ? t('auth.oauthStarting') : auth.configured === true ? t('auth.oauthRestart') : t('auth.oauthStart')),
              h('span', { style: styles.oauthHintText },
                auth.configured === true
                  ? (scopeMismatch ? t('auth.oauthHintBlocked') : credentialRejected ? t('auth.oauthHintRejected') : t('auth.oauthHintConfigured'))
                  : t('auth.oauthHint'))),
          flowError !== ''
            ? h('span', { style: styles.error }, `${t('auth.oauthFailed')}：${flowError}`)
            : null)
        : h('span', { style: styles.hint }, t('auth.oauthUnsupported'));

      const manualBlock = h('details', {
        open: manualOpen,
        onToggle: (event) => setManualOpen(event.currentTarget.open === true),
        style: styles.manualBox,
      },
      h('summary', { style: styles.manualSummary }, t('auth.manual')),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px', paddingTop: '8px' } },
        h('div', { style: styles.inlineRow },
          h('select', {
            style: styles.select,
            value: mode,
            'aria-label': t('auth.type'),
            onChange: (event) => changeMode(event.target.value),
          },
            h('option', { value: 'bearer' }, t('auth.presetBearer')),
            h('option', { value: 'apiKey' }, t('auth.presetApiKey')),
            h('option', { value: 'env' }, t('auth.presetEnv'))),
          isEnv
            ? h('input', {
              style: { ...styles.input, maxWidth: '150px' },
              value: name,
              placeholder: 'API_KEY',
              'aria-label': t('auth.name'),
              onChange: (event) => setName(event.target.value),
            })
            : h('input', {
              style: { ...styles.input, maxWidth: '150px' },
              value: header,
              placeholder: 'Authorization',
              'aria-label': t('auth.header'),
              onChange: (event) => setHeader(event.target.value),
            }),
          mode === 'bearer'
            ? h('input', {
              style: { ...styles.input, maxWidth: '92px' },
              value: scheme,
              placeholder: 'Bearer ',
              'aria-label': t('auth.scheme'),
              onChange: (event) => setScheme(event.target.value),
            })
            : null,
          h('input', {
            style: { ...styles.input, flex: '1 1 160px', minWidth: '120px' },
            type: 'password',
            value,
            placeholder: t('auth.valuePlaceholder'),
            'aria-label': t('auth.value'),
            autoComplete: 'off',
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => { if (event?.key === 'Enter') save(); },
          }),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.rowButton, disabled: busy || value.trim() === '', onClick: save },
            busy ? t('auth.saving') : t('auth.save'))),
        inline.length > 0
          ? h('span', { style: styles.hint }, t('auth.inlineHint').replace('{keys}', inline.join(', ')))
          : null,
        h('span', { style: styles.hint }, server?.origin === 'profile' ? t('auth.hintProfile') : t('auth.hint'))));

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', flex: '1 1 320px', minWidth: '0' } },
        h('div', { style: styles.inlineRow },
          h('span', { style: auth.configured === true ? styles.badgeOk : styles.hint }, statusText),
          auth.configured === true
            ? h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, disabled: busy, onClick: clear }, t('auth.clear'))
            : null),
        syncing
          ? h('span', { style: styles.syncRow },
            h('span', { className: 'mcpmm-spinner' }),
            t('auth.syncing'))
          : null,
        autoRenewing
          ? h('span', { style: styles.syncRow },
            h('span', { className: 'mcpmm-spinner' }),
            autoRenewHint)
          : autoRenewHint !== ''
            ? h('span', { style: autoRenewFailed || expired ? styles.warn : styles.hint }, autoRenewHint)
            : null,
        scopeMismatch
          ? h('span', { style: styles.warn }, scopeMismatchText)
          : credentialRejected
            ? h('span', { style: styles.warn }, t('auth.rejected'))
            : credentialMissing
              ? h('span', { style: styles.warn }, t('auth.rejectedMissing'))
              : null,
        oauthBlock,
        manualBlock,
        error !== '' ? h('span', { style: styles.error }, error) : null,
        message !== '' ? h('span', { style: styles.ok }, message) : null);
    }

    /**
     * 「按标签」视图的分组卡片。
     *
     * 与 AppGroupCard 的区别：标签是用户自己在服务详情里打的，不是一个可重命名的分组对象，
     * 所以没有「重命名 / 恢复自动识别」；标题就是标签本身。
     *
     */
    function TagGroupCard({ t, group, servers, collapsed, onToggle, renderServer }) {
      const name = group?.name ?? '';
      const total = Number.isFinite(Number(group?.total)) ? Number(group.total) : servers.length;
      const connected = Number.isFinite(Number(group?.connected)) ? Number(group.connected) : 0;
      const failed = Number.isFinite(Number(group?.failed)) ? Number(group.failed) : 0;
      const disabled = Number.isFinite(Number(group?.disabled)) ? Number(group.disabled) : 0;
      const toolCount = Number.isFinite(Number(group?.toolCount)) ? Number(group.toolCount) : 0;
      const untagged = group?.id === 'tag:__untagged__';

      return h('div', { className: 'mcpmm-card mcpmm-group-card', style: styles.groupCard, role: 'group', 'aria-label': name },
        h('div', { className: 'mcpmm-group-header', style: styles.groupHeader },
          h('button', {
            type: 'button',
            style: styles.groupToggle,
            'aria-expanded': collapsed !== true,
            onClick: onToggle,
          },
          h('span', { style: styles.groupIcon, 'aria-hidden': 'true' }, untagged ? '📥' : (group?.icon ?? '🏷️')),
          h('span', { style: styles.groupText },
            h('span', { style: styles.groupNameRow },
              h('span', { style: styles.groupName }, untagged ? t('tags.untagged') : name)),
            h('span', { style: styles.groupMetaRow },
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'apps.services', { count: total })),
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'apps.healthSummary', { connected, failed, disabled })),
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'toolCount', { count: toolCount })))),
          h('span', { style: styles.chevron, 'aria-hidden': 'true' }, collapsed === true ? '▸' : '▾'))),
        collapsed === true
          ? null
          : h('div', { style: styles.groupBody },
            servers.map((server) => renderServer(server))));
    }

    function AppGroupCard({
      t, app, servers, collapsed, onToggle, renderServer, onRename, onRestore, busy,
    }) {
      const [renaming, setRenaming] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      const name = app?.name ?? '';
      const source = app?.source;
      // 标题就是分组名：按域名分组时是域名，手动改名后是用户起的名字。
      const domain = app?.domain ?? '';
      // 域名归属（在线查到才有）：持有者是「这家公司」，注册商回答「挂在哪家服务商」。
      const owner = typeof app?.owner === 'string' ? app.owner : '';
      const registrar = typeof app?.registrar === 'string' ? app.registrar : '';
      const vendorLabel = owner !== '' ? owner : (typeof app?.vendor === 'string' ? app.vendor : '');
      const total = Number.isFinite(Number(app?.total)) ? Number(app.total) : servers.length;
      const connected = Number.isFinite(Number(app?.connected)) ? Number(app.connected) : 0;
      const failed = Number.isFinite(Number(app?.failed)) ? Number(app.failed) : 0;
      const disabled = Number.isFinite(Number(app?.disabled)) ? Number(app.disabled) : 0;
      const toolCount = Number.isFinite(Number(app?.toolCount)) ? Number(app.toolCount) : 0;

      const startRename = () => {
        setDraft(name);
        setRenaming(true);
      };
      const cancelRename = () => setRenaming(false);
      const commitRename = () => {
        setRenaming(false);
        onRename(draft);
      };

      return h('div', { className: 'mcpmm-card mcpmm-group-card', style: styles.groupCard, role: 'group', 'aria-label': name },
        h('div', { className: 'mcpmm-group-header', style: styles.groupHeader },
          h('button', {
            type: 'button',
            style: styles.groupToggle,
            'aria-expanded': collapsed !== true,
            onClick: onToggle,
          },
          h('span', { style: styles.groupIcon, 'aria-hidden': 'true' }, String(app?.icon ?? '🧩')),
          h('span', { style: styles.groupText },
            h('span', { style: styles.groupNameRow },
              h('span', { style: styles.groupName }, name),
              source === 'manual' ? h(Tag, null, t('apps.manual')) : null),
            h('span', { style: styles.groupMetaRow },
              // 副标题：厂商（或查到的持有者）· 域名。按域名分组时标题本身就是域名，不重复显示
              vendorLabel !== ''
                ? h('span', {
                  className: 'mcpmm-meta',
                  style: styles.groupMeta,
                  title: registrar !== '' ? format(t, 'apps.registrarHint', { name: registrar }) : undefined,
                }, vendorLabel)
                : null,
              domain !== '' && domain !== name ? h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, domain) : null,
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'apps.services', { count: total })),
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'apps.healthSummary', { connected, failed, disabled })),
              h('span', { className: 'mcpmm-meta', style: styles.groupMeta }, format(t, 'toolCount', { count: toolCount })))),
          h('span', { style: styles.chevron, 'aria-hidden': 'true' }, collapsed === true ? '▸' : '▾')),
          h('div', { style: styles.actions },
            h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: startRename, disabled: busy }, t('apps.rename')),
            source === 'manual'
              ? h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: onRestore, disabled: busy }, t('apps.restore'))
              : null)),
        renaming
          ? h('div', { style: styles.renameRow },
            h('input', {
              className: 'mcpmm-input',
              style: { ...styles.input, flex: '1 1 200px' },
              value: draft,
              'aria-label': t('apps.renamePlaceholder'),
              placeholder: t('apps.renamePlaceholder'),
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event?.key === 'Enter') commitRename();
                if (event?.key === 'Escape') cancelRename();
              },
            }),
            h('button', { type: 'button', className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton, onClick: commitRename, disabled: busy }, t('apps.save')),
            h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: cancelRename, disabled: busy }, t('apps.cancel')))
          : null,
        collapsed === true
          ? null
          : h('div', { style: styles.groupBody }, servers.map((server) => renderServer(server))));
    }

    // ── 服务行 ──────────────────────────────────────────────────────────────

    function ServerRow({
      t, server, prefs, pinned, probeResult, busy, prefsBusy, appLabel,
      onToggle, onProbe, onEdit, onRemove, onPin, onTags, onNote, onOpenTool, onAuthChanged,
    }) {
      const [expanded, setExpanded] = React.useState(false);
      const [confirming, setConfirming] = React.useState(false);
      const [tagEditing, setTagEditing] = React.useState(false);
      const [tagDraft, setTagDraft] = React.useState('');
      const [noteEditing, setNoteEditing] = React.useState(false);
      const [noteDraft, setNoteDraft] = React.useState('');
      const toolNames = toolNamesOf(server);
      // 探测失败时「0 个工具」是假信息：一次都没探通，不知道有几个
      const lastProbeFailed = probeResult?.ok === false;
      const tags = Array.isArray(prefs?.tags) ? prefs.tags : [];
      // 自动标签里只挑「有信息量」的两类展示成 chip；origin/transport/status 已经单独渲染。
      const metaTags = (Array.isArray(server.tags) ? server.tags : [])
        .filter((tag) => typeof tag === 'string' && (tag.startsWith('category:') || tag.startsWith('vendor:') || tag.startsWith('domain:') || tag.startsWith('owner:')))
        .map((tag) => {
          const index = tag.indexOf(':');
          return { key: tag, kind: tag.slice(0, index), value: tag.slice(index + 1) };
        });
      const note = typeof prefs?.note === 'string' ? prefs.note : '';
      const remote = remoteNameOf(probeResult);
      const probeOk = probeResult ? (probeResult.ok === true || probeResult.reachable === true) : false;
      // 一行里最多铺 3 个标签，其余折叠成 +N，避免行高被标签撑爆。
      const inlineTags = [...tags.map((tag) => ({ key: `u:${tag}`, text: `#${tag}` })),
        ...metaTags.map((item) => ({ key: item.key, text: `${t('tagHint.' + item.kind) ?? item.kind}·${item.value}` }))];
      const shownTags = inlineTags.slice(0, 3);
      const hiddenTagCount = inlineTags.length - shownTags.length;
      const detailOpen = expanded || tagEditing || noteEditing;

      const startTags = () => {
        setTagDraft(tags.join(', '));
        setTagEditing(true);
      };
      const commitTags = () => {
        const next = tagDraft.split(',').map((value) => value.trim()).filter(Boolean).slice(0, 8);
        onTags(next.length > 0 ? next : null);
        setTagEditing(false);
      };
      const startNote = () => {
        setNoteDraft(note);
        setNoteEditing(true);
      };
      const commitNote = () => {
        const next = noteDraft.trim();
        onNote(next === '' ? null : next);
        setNoteEditing(false);
      };

      return h('div', { className: 'mcpmm-row', style: styles.row, role: 'row' },
        h('div', { className: 'mcpmm-row-grid', style: styles.rowGrid },
          h('div', { style: styles.rowMainCell, role: 'cell' },
            h('div', { style: styles.rowNameLine },
              h(PinStar, { t, pinned, busy: prefsBusy, onToggle: () => onPin(!pinned) }),
              h('span', { style: styles.serverName, title: server.id }, server.serverName),
              h(Tag, { title: t('origin.' + server.origin) }, t('origin.' + server.origin)),
              server.duplicate ? h(Tag, { title: t('duplicateHint') }, t('duplicate')) : null,
              appLabel ? h(Tag, { title: format(t, 'apps.badgeTitle', { name: appLabel }) }, appLabel) : null),
            h('div', { style: styles.rowMetaLine },
              server.shortId && server.shortId !== server.serverName
                ? h('span', { style: styles.rowMetaText, title: server.id }, server.shortId)
                : null,
              server.endpoint
                ? h('span', { style: styles.endpoint, title: server.endpoint }, server.endpoint)
                : null,
              h('span', { style: styles.rowMetaChip, title: server.transport }, server.transport),
              h('span', { style: styles.rowMetaText },
                lastProbeFailed ? t('toolCountUnknown') : format(t, 'toolCount', { count: server.toolCount ?? 0 })),
              server.toolsRegistered === false && Number(server.toolCount) > 0
                ? h('span', {
                  style: styles.rowMetaChip,
                  title: format(t, 'toolsNotRegisteredHint', { count: server.toolCount }),
                }, t('toolsNotRegistered'))
                : null,
              Number(server.schemaTokens) > 0
                ? h('span', { style: styles.rowMetaChip, title: t('tokens.note') }, format(t, 'tokens.chip', { total: formatTokenAmount(server.schemaTokens) }))
                : null,
              shownTags.map((item) => h(Tag, { key: item.key, title: item.key.replace(/^u:/, '') }, item.text)),
              hiddenTagCount > 0
                ? h('span', { style: styles.rowMetaText, title: inlineTags.map((item) => item.text).join('  ') }, `+${hiddenTagCount}`)
                : null,
              h('button', {
                type: 'button',
                className: 'mcpmm-link',
                style: styles.link,
                'aria-expanded': detailOpen === true,
                onClick: () => setExpanded((value) => !value),
              }, detailOpen ? t('rowDetail.hide') : t('rowDetail.show'))),
            note !== ''
              ? h('p', { style: { ...styles.noteBox, fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: note }, note)
              : null,
            server.error ? h('div', { style: { ...styles.error, fontSize: '11.5px' }, title: server.error }, server.error) : null,
            probeResult
              ? h('div', { style: probeOk ? { ...styles.hint, fontSize: '11.5px' } : { ...styles.error, fontSize: '11.5px' } },
                probeOk
                  ? format(t, 'probeOk', { latency: probeResult.latencyMs ?? 0, count: probeResult.toolCount ?? 0 }) + (remote ? ` · ${remote}` : '')
                  : format(t, 'probeFailed', { message: probeResult.error ?? '' }))
              : null),
          h('div', { style: styles.rowStatusCell, role: 'cell' }, h(Badge, {
            t,
            status: server.status,
            // 探测没通就别写「无工具」：不知道有几个工具，不等于没有
            label: server.status === 'no-tools' && lastProbeFailed ? t('status.probeFailed') : undefined,
          })),
          h('div', { style: styles.rowActionCluster, role: 'cell' },
            h('div', { style: styles.actions, className: 'mcpmm-hover-actions' },
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.rowButton, onClick: onProbe, disabled: busy }, busy ? t('probing') : t('probe')),
              h('button', { type: 'button', className: 'mcpmm-btn', style: styles.rowButton, onClick: onEdit }, t('edit')),
              h('button', {
                type: 'button',
                className: 'mcpmm-btn',
                style: confirming ? { ...styles.rowButton, color: 'var(--mcpmm-error)' } : styles.rowButton,
                onClick: () => (confirming ? onRemove() : setConfirming(true)),
                onBlur: () => setConfirming(false),
              }, confirming ? t('confirmRemove') : t('remove'))),
            h(Switch, { t, enabled: server.enabled, busy, onToggle: onToggle }))),

        detailOpen
          ? h('div', { style: styles.rowDetail },
            h('div', { style: styles.rowDetailInner },
              h(ProbeHistoryDots, { t, history: historyOf(server, prefs) }),
              probeResult && !probeOk
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '6px' } },
                  probeResult.exitCode !== undefined ? h('div', { style: styles.hint }, `exitCode=${probeResult.exitCode}`) : null,
                  probeResult.stderr
                    ? h('div', null,
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
                        h('span', { style: styles.hint }, t('probeStderr')),
                        h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: () => copyDiagnostics(probeResult) }, t('copyDiagnostics'))),
                      h('pre', { style: { ...styles.code, maxHeight: '140px' } }, probeResult.stderr))
                    : null)
                : null,
              h('div', { style: styles.rowDetailSection },
                h('span', { style: styles.rowDetailLabel }, t('tags.label')),
                tagEditing
                  ? h('div', { style: styles.inlineRow },
                    h('input', {
                      style: { ...styles.input, fontSize: '11.5px', height: '26px', padding: '0 8px', maxWidth: '260px' },
                      value: tagDraft,
                      placeholder: t('tags.placeholder'),
                      'aria-label': t('tags.placeholder'),
                      autoFocus: true,
                      onChange: (event) => setTagDraft(event.target.value),
                      onKeyDown: (event) => {
                        if (event?.key === 'Enter') commitTags();
                        if (event?.key === 'Escape') setTagEditing(false);
                      },
                    }),
                    h('button', { type: 'button', className: 'mcpmm-btn', style: styles.rowButton, onClick: commitTags }, t('tags.save')),
                    h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: () => setTagEditing(false) }, t('cancel')))
                  : h('div', { style: styles.filterChips },
                    tags.length > 0
                      ? tags.map((tag) => h(Tag, { key: tag }, `#${tag}`))
                      : h('span', { style: styles.hint }, t('tagsEmpty')),
                    h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: startTags }, t('tags.edit')))),
              h('div', { style: styles.rowDetailSection },
                h('span', { style: styles.rowDetailLabel }, t('note.label')),
                noteEditing
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 auto' } },
                    h('textarea', {
                      style: { ...styles.textarea, minHeight: '52px', fontSize: '12px' },
                      value: noteDraft,
                      placeholder: t('note.placeholder'),
                      'aria-label': t('note.placeholder'),
                      autoFocus: true,
                      onChange: (event) => setNoteDraft(event.target.value),
                    }),
                    h('div', { style: styles.inlineRow },
                      h('button', { type: 'button', className: 'mcpmm-btn', style: styles.rowButton, onClick: commitNote }, t('note.save')),
                      h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: () => setNoteEditing(false) }, t('cancel'))))
                  : h('div', { style: styles.inlineRow },
                    note !== '' ? h('span', { style: styles.noteBox }, note) : h('span', { style: styles.hint }, t('noteEmpty')),
                    h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: startNote }, note !== '' ? t('note.edit') : t('note.add')))),
              h('div', { style: styles.rowDetailSection },
                h('span', { style: styles.rowDetailLabel }, t('auth.title')),
                h(AuthPanel, { key: server.serverName, t, server, onChanged: onAuthChanged })),
              h('div', { style: styles.rowDetailSection },
                h('span', { style: styles.rowDetailLabel }, t('toolsLabel')),
                toolNames.length > 0
                  ? h('div', { style: styles.toolList },
                    toolNames.map((toolName) => h('button', {
                      key: toolName,
                      type: 'button',
                      className: 'mcpmm-tool-chip',
                      style: styles.toolChip,
                      title: toolName,
                      onClick: () => onOpenTool({ serverId: server.id, serverName: server.serverName, toolName }),
                    }, toolName)))
                  : h('span', { style: styles.hint }, t('noTools')))))
          : null);
    }

    // ── 主面板 ──────────────────────────────────────────────────────────────

    function McpManagerSection({ t, refreshToken = 0, sectionTitle }) {
      const [state, setState] = React.useState({
        phase: 'loading', servers: [], summary: null, prefs: {}, provisionFailures: {}, message: '',
      });
      const [query, setQuery] = React.useState('');
      const [statusFilter, setStatusFilter] = React.useState('');
      const [editing, setEditing] = React.useState(null);
      const [importing, setImporting] = React.useState(false);
      const [exporting, setExporting] = React.useState(false);
      const [doctorOpen, setDoctorOpen] = React.useState(false);
      const [toolsOpen, setToolsOpen] = React.useState(false);
      const [selection, setSelection] = React.useState(null);
      const [probes, setProbes] = React.useState({});
      const [busy, setBusy] = React.useState({});
      const [prefsBusy, setPrefsBusy] = React.useState({});
      const [notice, setNotice] = React.useState(null);
      const [probeAll, setProbeAll] = React.useState({ busy: false, done: 0, total: 0, ok: 0 });
      const [autoProbeBusy, setAutoProbeBusy] = React.useState(false);
      const [viewMode, setViewMode] = React.useState(readStoredView);
      const [appFilter, setAppFilter] = React.useState('');
      const [originFilter, setOriginFilter] = React.useState('');
      const [tagFilter, setTagFilter] = React.useState([]);
      const [collapsedApps, setCollapsedApps] = React.useState({});
      // 标签分面计数（host 算）。null = 还没拉到，显示时退回 summary.tags。
      const [tagFacets, setTagFacets] = React.useState(null);
      const [appBusy, setAppBusy] = React.useState('');
      const mounted = React.useRef(true);
      const autoProbeRan = React.useRef(false);
      const serversRef = React.useRef([]);

      React.useEffect(() => () => { mounted.current = false; }, []);

      const load = React.useCallback(async () => {
        try {
          const payload = await api.state();
          if (!mounted.current) return;
          const prefs = payload?.prefs ?? {};
          setState({
            phase: 'ready',
            servers: Array.isArray(payload?.servers) ? payload.servers : [],
            summary: payload?.summary ?? null,
            // 「按标签」视图的分组由 host 算好；不接住的话切到该视图会空。
            tagGroups: Array.isArray(payload?.tagGroups) ? payload.tagGroups : [],
            // 未分组服务的建议标签（按厂商推导），供「一键打标」用。
            prefs: prefs !== null && typeof prefs === 'object' ? prefs : {},
            storePath: payload?.storePath,
            prefsPath: payload?.prefsPath,
            storeError: payload?.storeError,
            prefsError: payload?.prefsError,
            provisionFailures: payload?.provisionFailures ?? {},
            tokens: payload?.tokens ?? null,
            message: '',
          });
        } catch (error) {
          if (!mounted.current) return;
          setState((previous) => ({ ...previous, phase: 'error', message: String(error?.message ?? error) }));
        }
      }, []);

      React.useEffect(() => {
        load();
        const timer = setInterval(load, AUTO_REFRESH_MS);
        return () => clearInterval(timer);
      }, [load, refreshToken]);

      const servers = state.servers ?? [];
      serversRef.current = servers;

      const notify = React.useCallback((text, kind) => {
        const normalized = kind === 'error' || kind === 'warn' ? kind : 'ok';
        setNotice({ text: String(text ?? ''), kind: normalized });
      }, []);

      const toggleBusy = (id, value) => setBusy((previous) => ({ ...previous, [id]: value }));
      const togglePrefsBusy = (id, value) => setPrefsBusy((previous) => ({ ...previous, [id]: value }));

      const toggle = async (server) => {
        toggleBusy(server.id, true);
        try {
          await api.action('setEnabled', { server: server.id, enabled: !server.enabled });
          await load();
        } catch (error) {
          notify(format(t, 'toggleFailed', { message: String(error?.message ?? error) }), 'error');
        } finally {
          toggleBusy(server.id, false);
        }
      };

      const probe = async (server) => {
        toggleBusy(server.id, true);
        try {
          const result = await api.action('probe', { server: server.id });
          if (mounted.current) setProbes((previous) => ({ ...previous, [server.id]: result ?? {} }));
          // 探针会写入 prefs 历史：刷新一次让行内色点与成功率同步。
          await load();
        } catch (error) {
          if (mounted.current) {
            setProbes((previous) => ({
              ...previous,
              [server.id]: { ok: false, reachable: false, latencyMs: 0, error: String(error?.message ?? error) },
            }));
          }
        } finally {
          toggleBusy(server.id, false);
        }
      };

      const remove = async (server) => {
        toggleBusy(server.id, true);
        try {
          const result = await api.action('remove', { server: server.id });
          notify(result?.warning ?? format(t, 'notice.serverRemoved', { name: server.serverName }), result?.warning ? 'warn' : 'ok');
          await load();
        } catch (error) {
          notify(format(t, 'notice.removeFailed', { message: String(error?.message ?? error) }), 'error');
        } finally {
          toggleBusy(server.id, false);
        }
      };

      const patchPrefs = async (server, patch, errorKey) => {
        togglePrefsBusy(server.id, true);
        try {
          await api.action('patchPrefs', { server: server.id, patch });
          await load();
        } catch (error) {
          notify(format(t, errorKey, { message: String(error?.message ?? error) }), 'error');
        } finally {
          togglePrefsBusy(server.id, false);
        }
      };

      const runProbeAll = React.useCallback(async () => {
        const enabledCount = (serversRef.current ?? []).filter((server) => server.enabled).length;
        setProbeAll({ busy: true, done: 0, total: enabledCount, ok: 0 });
        try {
          const result = await api.action('probeMany', { includeDisabled: false });
          const results = Array.isArray(result?.results) ? result.results : [];
          const total = Number.isFinite(Number(result?.total)) ? Number(result.total) : results.length;
          const ok = Number.isFinite(Number(result?.ok)) ? Number(result.ok) : results.filter((item) => item?.ok === true).length;
          if (mounted.current) {
            setProbes((previous) => {
              const next = { ...previous };
              for (const item of results) {
                if (item && typeof item.serverName === 'string') next[`name:${item.serverName}`] = item;
              }
              return next;
            });
            setProbeAll({ busy: false, done: total, total, ok });
          }
          await load();
        } catch (error) {
          if (mounted.current) setProbeAll({ busy: false, done: 0, total: enabledCount, ok: 0 });
          notify(format(t, 'health.probeAllFailed', { message: String(error?.message ?? error) }), 'error');
        }
      }, [load, notify, t]);

      const setAutoProbe = async (next) => {
        setAutoProbeBusy(true);
        try {
          await api.action('setUiPrefs', { patch: { autoProbe: next === true } });
          await load();
        } catch (error) {
          notify(format(t, 'health.autoProbeFailed', { message: String(error?.message ?? error) }), 'error');
        } finally {
          setAutoProbeBusy(false);
        }
      };

      const changeView = (mode) => {
        const next = mode === 'flat' || mode === 'tags' ? mode : 'apps';
        setViewMode(next);
        storeView(next);
      };

      const renameApp = async (app, name) => {
        if (app === null || typeof app !== 'object' || typeof app.id !== 'string') return;
        const trimmed = typeof name === 'string' ? name.trim().slice(0, APP_NAME_LIMIT) : '';
        setAppBusy(app.id);
        try {
          await api.action('renameApp', { app: app.id, name: trimmed === '' ? null : trimmed });
          await load();
          notify(trimmed === '' ? t('apps.restored') : format(t, 'apps.renamed', { name: trimmed }), 'ok');
        } catch (error) {
          notify(format(t, 'apps.renameFailed', { message: String(error?.message ?? error) }), 'error');
        } finally {
          setAppBusy('');
        }
      };

      const autoProbeOn = state.prefs?.ui?.autoProbe === true;

      React.useEffect(() => {
        if (autoProbeRan.current) return;
        if (state.phase !== 'ready') return;
        if (autoProbeOn !== true) return;
        autoProbeRan.current = true;
        runProbeAll();
      }, [state.phase, autoProbeOn]);

      const prefsServers = prefsServersOf(state);
      const pinnedOf = (server) => isPinned(server, prefsServers[server.serverName]);
      const sorted = [...servers].sort((left, right) => compareServers(left, right, pinnedOf));
      const apps = appsOf(state);
      const multiApps = apps.filter((app) => (Number.isFinite(Number(app.total)) ? Number(app.total) : 0) >= 2);
      // 应用被重命名/恢复后 id 会变：旧筛选值自动失效，避免视图突然空白。
      const activeAppFilter = appFilter !== '' && apps.some((app) => app.id === appFilter) ? appFilter : '';

      // 分面计数：筛选条件或底层数据变了就重算。
      // 用 activeAppFilter 而不是 appFilter——旧的应用 id 在界面上已被忽略，
      // 分面也必须跟着忽略，否则条上会整排消失。
      // 依赖 state.servers 是故意的：服务/标签增删后计数要跟着变，本地小请求代价可忽略。
      React.useEffect(() => {
        let cancelled = false;
        api.action('tagFacets', {
          selected: tagFilter,
          status: statusFilter,
          origin: originFilter,
          app: activeAppFilter,
        })
          .then((result) => {
            if (cancelled || !mounted.current) return;
            setTagFacets(Array.isArray(result?.facets) ? result.facets : []);
          })
          .catch(() => {
            // 计数是辅助信息，失败时保留上一次的值，不打断主界面。
          });
        return () => { cancelled = true; };
      }, [tagFilter, statusFilter, originFilter, activeAppFilter, refreshToken, state.servers]);
      const filtered = sorted.filter((server) => {
        if (statusFilter !== '' && server.status !== statusFilter) return false;
        if (originFilter !== '' && server.origin !== originFilter) return false;
        if (tagFilter.length > 0) {
          const own = Array.isArray(server.tags) ? server.tags : [];
          if (!tagFilter.every((tag) => own.includes(tag))) return false;
        }
        if (activeAppFilter !== '' && appOfServer(server).id !== activeAppFilter) return false;
        if (query.trim() === '') return true;
        const needle = query.trim().toLowerCase();
        return String(server.serverName ?? '').toLowerCase().includes(needle)
          || String(server.id ?? '').toLowerCase().includes(needle)
          || String(server.shortId ?? '').toLowerCase().includes(needle)
          || String(server.transport ?? '').toLowerCase().includes(needle)
          || String(server.endpoint ?? '').toLowerCase().includes(needle)
          || String(appOfServer(server).name ?? '').toLowerCase().includes(needle)
          || toolNamesOf(server).some((toolName) => String(toolName).toLowerCase().includes(needle));
      });

      // 按「可见服务」分组：组排序沿用 state.apps 的顺序（找不到的排最后）。
      const visibleByApp = new Map();
      for (const server of filtered) {
        const app = appOfServer(server);
        const list = visibleByApp.get(app.id) ?? [];
        list.push(server);
        visibleByApp.set(app.id, list);
      }
      const appOrder = new Map(apps.map((app, index) => [app.id, index]));
      const orderedGroupIds = [...visibleByApp.keys()].sort((left, right) => {
        const leftIndex = appOrder.has(left) ? appOrder.get(left) : Number.MAX_SAFE_INTEGER;
        const rightIndex = appOrder.has(right) ? appOrder.get(right) : Number.MAX_SAFE_INTEGER;
        return leftIndex - rightIndex || String(left).localeCompare(String(right));
      });
      const visibleGroups = orderedGroupIds.map((id) => ({
        app: apps.find((app) => app.id === id) ?? appOfServer(visibleByApp.get(id)[0]),
        servers: visibleByApp.get(id) ?? [],
      }));
      // 「按域名」视图：有 URL 的服务按可注册域名归组，域名不同的各成一张卡，
      // 哪怕只有 1 个服务也独立成卡；本地服务（app.source === 'self'）归到「独立服务」区。
      const cardGroups = visibleGroups.filter((group) => group.app?.source !== 'self');
      const singletonRows = visibleGroups
        .filter((group) => group.app?.source === 'self')
        .map((group) => ({ server: group.servers[0], app: group.app }));
      singletonRows.sort((left, right) => compareServers(left.server, right.server, pinnedOf));

      // 「按标签」视图的分组：host 已按标签算好（state.tagGroups），这里只按当前筛选裁剪。
      // 标签是多维度的：一个服务打了两个标签会出现在两组里；没打标签的进「未分组」。
      const filteredById = new Map(filtered.map((server) => [server.id, server]));
      const tagGroups = (Array.isArray(state?.tagGroups) ? state.tagGroups : [])
        .map((group) => ({
          group,
          servers: (Array.isArray(group?.serverIds) ? group.serverIds : [])
            .map((id) => filteredById.get(id))
            .filter((server) => server !== undefined),
        }))
        .filter((entry) => entry.servers.length > 0);

      const startEdit = (server) => setEditing({
        mode: 'edit',
        server,
        manualApp: typeof prefsServers[server.serverName]?.app === 'string' ? prefsServers[server.serverName].app : '',
        detectedApp: String(server.app?.name ?? server.serverName ?? ''),
      });

      const rowHandlers = (server) => ({
        key: server.id,
        t,
        server,
        prefs: prefsServers[server.serverName] ?? {},
        pinned: typeof server.pinned === 'boolean' ? server.pinned : prefsServers[server.serverName]?.pinned === true,
        probeResult: probes[server.id] ?? probes[`name:${server.serverName}`],
        busy: busy[server.id] === true,
        prefsBusy: prefsBusy[server.id] === true,
        onToggle: () => toggle(server),
        onProbe: () => probe(server),
        onEdit: () => startEdit(server),
        onRemove: () => remove(server),
        onPin: (nextPinned) => patchPrefs(server, { pinned: nextPinned }, 'notice.pinFailed'),
        onTags: (tags) => patchPrefs(server, { tags }, 'notice.tagsFailed'),
        onNote: (note) => patchPrefs(server, { note }, 'notice.noteFailed'),
        onOpenTool: (tool) => setSelection(tool),
        onAuthChanged: () => { load(); },
      });
      const renderServer = (server, appLabel) => h(ServerRow, {
        ...rowHandlers(server),
        ...(appLabel ? { appLabel } : {}),
      });

      const summary = state.summary;
      const statusCounts = Object.fromEntries(STATUS_KEYS.map((key) => [key, servers.filter((server) => server.status === key).length]));
      // 空列表时必须说清「为什么空」：把生效中的筛选逐条列出来，并给一键清除。
      const activeFilters = [
        statusFilter !== '' ? { key: 'status', text: format(t, 'filter.chipStatus', { value: t(`status.${statusFilter}`) }) } : null,
        originFilter !== '' ? { key: 'origin', text: format(t, 'filter.chipOrigin', { value: t(`origin.${originFilter}`) }) } : null,
        ...tagFilter.map((tag) => ({ key: `tag:${tag}`, text: format(t, 'filter.chipTag', { value: tag }) })),
        activeAppFilter !== ''
          ? { key: 'app', text: format(t, 'filter.chipApp', { value: String(apps.find((app) => app.id === activeAppFilter)?.name ?? activeAppFilter) }) }
          : null,
        query.trim() !== '' ? { key: 'query', text: format(t, 'filter.chipQuery', { value: query.trim() }) } : null,
      ].filter(Boolean);
      const clearFilters = () => {
        setStatusFilter('');
        setOriginFilter('');
        setTagFilter([]);
        setAppFilter('');
        setQuery('');
      };
      const rateText = probeRateText(t, prefsServers);
      // 标签分面计数：每个标签显示「在当前其它筛选条件下，再加它还剩几个」。
      // 用全局个数的话，交叉筛选（与）看起来就像不支持——数字不随其它标签变，
      // 用户看不出「选了内网之后研发还剩几个」。
      // 计数由 host 算（lib/inventory.js#facetTagCounts），客户端只负责显示。
      // 首次分面还没回来时退回 summary.tags（全局个数），不留空白。
      const facetSource = Array.isArray(tagFacets)
        ? tagFacets
        : (Array.isArray(summary?.tags) ? summary.tags : []);
      const tagOptions = facetSource.filter((item) => {
        const tag = item?.tag;
        if (typeof tag !== 'string') return false;
        if (tag === 'runtime-only' || tag === 'duplicate') return false;
        // category: / vendor: 是目录带来的元信息（服务行上已经当 chip 展示），
        // 不作为筛选项：否则筛完切到「按标签」视图，服务不在任何组里，看起来像丢了。
        return !/^(origin|transport|status|category|vendor):/.test(tag);
      });
      // 已选中的标签必须一直留在条上：分面只统计「基线筛选后仍存在的标签」，
      // 一旦某个标签被状态/来源筛选清空，它会从条上消失，用户就再也取消不掉它了。
      const shownTags = new Set(tagOptions.map((item) => item?.tag));
      for (const tag of tagFilter) {
        if (!shownTags.has(tag)) tagOptions.push({ tag, count: 0 });
      }

      const header = h('div', { style: styles.pageHeader },
        h('span', { style: styles.brandMark, 'aria-hidden': 'true' },
          h('svg', {
            width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
          },
          h('path', { d: 'M9 7V3M15 7V3' }),
          h('path', { d: 'M6 7h12v4a6 6 0 0 1-12 0V7Z' }),
          h('path', { d: 'M12 17v4' }))),
        h('div', { style: styles.pageTitleWrap },
          h('h3', { style: styles.title }, sectionTitle ?? t('title')),
          h('p', { style: styles.subtitle }, t('subtitle'))),
        h('div', { style: styles.pageActions },
          h('button', {
            type: 'button',
            className: 'mcpmm-btn',
            style: toolsOpen ? { ...styles.button, ...styles.chipActive } : styles.button,
            'aria-pressed': toolsOpen === true,
            onClick: () => setToolsOpen((value) => !value),
          }, t('tools.center')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => setDoctorOpen((value) => !value), 'aria-expanded': doctorOpen === true }, t('doctor.run')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: load }, t('refresh'))));

      if (state.phase === 'loading') {
        return h('div', { style: styles.root, className: 'mcpmm-root' }, h(StyleTag, null), header,
          h('div', { style: styles.emptyState },
            h('span', { style: styles.emptyIcon, 'aria-hidden': 'true' }, '◌'),
            h('p', { style: styles.emptyText }, t('loading'))));
      }
      if (state.phase === 'error') {
        return h('div', { style: styles.root, className: 'mcpmm-root' }, h(StyleTag, null), header,
          h('div', { style: styles.emptyState },
            h('span', { style: styles.emptyIcon, 'aria-hidden': 'true' }, '⚠'),
            h('p', { style: styles.error }, `${t('errorApi')}（${state.message}）`),
            h('button', {
              type: 'button',
              className: 'mcpmm-btn mcpmm-btn--primary',
              style: styles.primaryButton,
              onClick: () => {
                if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
              },
            }, t('reloadPage'))));
      }

      const noticeStyle = notice?.kind === 'error'
        ? { ...styles.notice, color: 'var(--dsw-alias-state-error-primary, #d0563b)', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d0563b) 12%, transparent)' }
        : notice?.kind === 'warn'
          ? { ...styles.notice, color: 'var(--dsw-alias-state-warn-primary, #d08b24)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d08b24) 12%, transparent)' }
          : { ...styles.notice, color: 'var(--dsw-alias-state-success-primary, #2f9e6e)', background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f9e6e) 12%, transparent)' };

      return h('div', { style: styles.root, className: 'mcpmm-root mcpmm-page' },
        h(StyleTag, null),
        header,
        notice ? h('p', { role: 'status', 'aria-live': 'polite', style: noticeStyle }, notice.text) : null,
        state.storeError ? h('p', { style: styles.error }, format(t, 'storeError', { message: state.storeError })) : null,
        state.prefsError ? h('p', { style: styles.error }, format(t, 'prefsError', { message: state.prefsError })) : null,
        Object.keys(state.provisionFailures ?? {}).length > 0
          ? h('div', null,
            h('p', { style: styles.error }, format(t, 'provisionFailures', { count: Object.keys(state.provisionFailures).length })),
            Object.entries(state.provisionFailures).map(([name, message]) => h('p', { key: name, style: styles.hint }, `- ${name}: ${message}`)))
          : null,

        h('div', { className: 'mcpmm-filters' },
          h('div', { className: 'mcpmm-fgroup' },
            h('span', { className: 'mcpmm-flabel' }, t('filter.status')),
            h('div', { className: 'mcpmm-track', role: 'group', 'aria-label': t('filter.status') },
              h(FilterPill, {
                label: t('filter.all'),
                count: servers.length,
                pressed: statusFilter === '',
                onClick: () => setStatusFilter(''),
              }),
              STATUS_KEYS.map((key) => {
                const count = statusCounts[key] ?? 0;
                const active = statusFilter === key;
                return h(FilterPill, {
                  key,
                  label: t(`status.${key}`),
                  count,
                  dotColor: STATUS_COLORS[key] ?? 'var(--mcpmm-idle)',
                  pressed: active,
                  // 计数为 0 的状态点了必然是空列表，直接不给点；已经选中的除外（刷新后可能变 0）。
                  disabled: count === 0 && !active,
                  title: count === 0 && !active ? format(t, 'filter.noMatch', { label: t(`status.${key}`) }) : t(`status.${key}`),
                  onClick: () => setStatusFilter(active ? '' : key),
                });
              }))),
          h('span', { style: styles.statSpacer }),
          h('button', {
            type: 'button',
            className: 'mcpmm-btn mcpmm-btn--primary',
            style: styles.primaryButton,
            disabled: probeAll.busy === true,
            title: rateText !== '' ? rateText : t('health.noHistory'),
            onClick: runProbeAll,
          }, probeAll.busy === true
            ? format(t, 'health.probingCount', { done: probeAll.done ?? 0, total: probeAll.total ?? 0 })
            : t('health.probeAll')),
          rateText ? h('span', { style: styles.rateText }, rateText) : null,
          h('span', { style: styles.statDivider }),
          h('label', { style: styles.autoProbe, title: t('health.autoProbeHint') },
            h('span', null, t('health.autoProbe')),
            h(Switch, {
              t,
              enabled: autoProbeOn,
              busy: autoProbeBusy,
              onToggle: () => setAutoProbe(!autoProbeOn),
              ariaLabel: t('health.autoProbe'),
            }))),

        h('div', { style: styles.toolbar },
          h('div', { style: styles.searchBox },
            h('span', { style: styles.searchIcon, 'aria-hidden': 'true' },
              h('svg', {
                width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
                stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round',
              },
              h('circle', { cx: 11, cy: 11, r: 7 }),
              h('path', { d: 'm20 20-3.6-3.6' }))),
            h('input', {
              style: styles.searchInput,
              value: query,
              placeholder: t('searchPlaceholder'),
              'aria-label': t('searchPlaceholder'),
              onChange: (event) => setQuery(event.target.value),
            })),
          h('div', { className: 'mcpmm-fgroup' },
            h('span', { className: 'mcpmm-flabel' }, t('filter.origin')),
            h('div', { className: 'mcpmm-track', role: 'group', 'aria-label': t('filter.origin') },
              [['', t('filter.all'), summary?.total],
                ['profile', t('origin.profile'), summary?.byOrigin?.profile],
                ['managed', t('origin.managed'), summary?.byOrigin?.managed],
                ['market', t('origin.market'), summary?.byOrigin?.market]]
                .map(([value, label, count]) => h(FilterPill, {
                  key: value === '' ? 'all' : value,
                  label,
                  count: Number(count),
                  pressed: originFilter === value,
                  disabled: value !== '' && Number(count) === 0 && originFilter !== value,
                  onClick: () => setOriginFilter(value),
                })))),
          h('span', { style: styles.statSpacer }),
          h('div', { className: 'mcpmm-fgroup' },
            h('span', { className: 'mcpmm-flabel' }, t('view.label')),
            h('div', { className: 'mcpmm-track', role: 'group', 'aria-label': t('view.label') },
              h(FilterPill, {
                label: t('view.apps'),
                pressed: viewMode === 'apps',
                onClick: () => changeView('apps'),
              }),
              h(FilterPill, {
                label: t('view.tags'),
                pressed: viewMode === 'tags',
                onClick: () => changeView('tags'),
              }),
              h(FilterPill, {
                label: t('view.flat'),
                pressed: viewMode === 'flat',
                onClick: () => changeView('flat'),
              }))),
          h('button', { type: 'button', className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton, onClick: () => setEditing({ mode: 'add' }) }, t('add')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => setImporting(true) }, t('import')),
          h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => setExporting(true) }, t('export'))),

        (tagOptions.length > 0 || multiApps.length > 0)
          ? h('div', { style: styles.filterBar },
            tagOptions.length > 0
              ? h('div', { style: styles.filterChips },
                h('span', { style: styles.filterLabel, title: t('filter.tagMultiHint') }, t('filter.tags')),
                tagOptions.map((item) => {
                  const active = tagFilter.includes(item.tag);
                  // 选了 2 个及以上标签 = 多选（交集）模式，数字口径变成「再加它还剩几个」；
                  // 单选时数字是每个标签自己的总数（host 侧 facetTagCounts 按同一口径算）。
                  const crossMode = tagFilter.length > 1;
                  // 计数 0 = 在当前其它筛选下再加这个标签就是空集，点它只会得到空列表。
                  const empty = !active && item.count === 0;
                  return h('button', {
                    key: item.tag,
                    type: 'button',
                    'aria-pressed': active,
                    disabled: empty,
                    className: 'mcpmm-chip',
                    style: empty
                      ? { ...styles.chip, opacity: 0.45 }
                      : (active ? { ...styles.chip, ...styles.chipActive } : styles.chip),
                    title: empty
                      ? (crossMode
                        ? format(t, 'filter.tagEmpty', { value: item.tag })
                        : format(t, 'filter.tagEmptySingle', { value: item.tag }))
                      : (crossMode && !active
                        ? format(t, 'filter.tagHint', { value: item.tag, count: item.count })
                        : format(t, 'filter.tagHintSingle', { value: item.tag, count: item.count })),
                    onClick: (event) => {
                      if (empty) return;
                      // 普通点击 = 单选：点哪个哪个就选中，其它自动取消；再点一次取消。
                      // 按住 Cmd/Ctrl 点 = 多选：多个标签按「与」组合（交集）。
                      const multi = Boolean(event.metaKey || event.ctrlKey);
                      setTagFilter((previous) => {
                        if (multi) {
                          return previous.includes(item.tag)
                            ? previous.filter((tag) => tag !== item.tag)
                            : [...previous, item.tag];
                        }
                        return previous.includes(item.tag) ? [] : [item.tag];
                      });
                    },
                  }, `${tagLabel(t, item.tag)} ${item.count}`);
                }),
                tagFilter.length > 0
                  ? h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: () => setTagFilter([]) }, t('filter.clear'))
                  : null,
                tagFilter.length > 1
                  ? h('span', { style: styles.tagHint, title: t('filter.tagMultiHint') }, format(t, 'filter.tagMultiActive', { count: tagFilter.length }))
                  : null)
              : null,
            multiApps.length > 0
              ? h('div', { style: styles.filterChips },
                h('span', { style: styles.filterLabel }, t('apps.filterLabel')),
                h('button', {
                  type: 'button',
                  'aria-pressed': activeAppFilter === '',
                  className: 'mcpmm-chip',
                  style: activeAppFilter === '' ? { ...styles.chip, ...styles.chipActive } : styles.chip,
                  onClick: () => setAppFilter(''),
                }, t('apps.filterAll')),
                multiApps.map((app) => h('button', {
                  key: app.id,
                  type: 'button',
                  'aria-pressed': activeAppFilter === app.id,
                  className: 'mcpmm-chip',
                  style: activeAppFilter === app.id ? { ...styles.chip, ...styles.chipActive } : styles.chip,
                  title: String(app.name ?? ''),
                  onClick: () => setAppFilter((previous) => (previous === app.id ? '' : app.id)),
                }, `${app.icon ? `${app.icon} ` : ''}${String(app.name ?? '')} ${Number.isFinite(Number(app.total)) ? Number(app.total) : 0}`)))
              : null)
          : null,

        editing
          ? h(EditPanel, {
            t,
            mode: editing.mode,
            server: editing.server,
            manualApp: editing.manualApp,
            detectedApp: editing.detectedApp,
            onClose: () => setEditing(null),
            onSaved: (message, kind) => { notify(message, kind ?? 'ok'); load(); },
          })
          : null,
        importing
          ? h(ImportPanel, {
            t,
            onClose: () => setImporting(false),
            onImported: (message) => { notify(message, 'ok'); load(); },
          })
          : null,
        exporting
          ? h(ExportPanel, { t, onClose: () => setExporting(false) })
          : null,
        doctorOpen
          ? h(DoctorPanel, {
            t,
            onClose: () => setDoctorOpen(false),
            onLocate: (serverName) => {
              setQuery(String(serverName));
              setStatusFilter('');
              setAppFilter('');
              setDoctorOpen(false);
            },
          })
          : null,
        toolsOpen
          ? h(ToolCenter, {
            t,
            onOpenTool: (tool) => setSelection(tool),
          })
          : null,

        servers.length === 0 || filtered.length === 0
          ? h('div', { style: styles.emptyState },
            h('span', { style: styles.emptyIcon, 'aria-hidden': 'true' },
              h('svg', {
                width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none',
                stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
              },
              h('path', { d: 'M9 7V3M15 7V3' }),
              h('path', { d: 'M6 7h12v4a6 6 0 0 1-12 0V7Z' }),
              h('path', { d: 'M12 17v4' }))),
            h('p', { style: styles.emptyText },
              filtered.length === 0 && activeFilters.length > 0
                ? t('emptyFiltered')
                : (viewMode === 'flat' ? t('empty') : t('apps.empty'))),
            activeFilters.length > 0
              ? h('div', { style: styles.emptyFilters },
                activeFilters.map((item) => h('span', { key: item.key, style: styles.emptyChip }, item.text)),
                h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: clearFilters }, t('filter.clearAll')))
              : null)
          : viewMode === 'flat'
            ? h('div', { style: styles.listCard },
              h('div', { style: styles.listHead },
                h('span', { style: styles.listHeadCell }, t('listHead.server')),
                h('span', { style: styles.listHeadCell }, t('listHead.status')),
                h('span', { style: { ...styles.listHeadCell, textAlign: 'right' } }, t('listHead.actions'))),
              h('div', { style: styles.table, role: 'table', 'aria-label': t('title') },
                filtered.map((server) => renderServer(server))))
            : viewMode === 'tags'
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                tagGroups.map((entry) => h(TagGroupCard, {
                  key: entry.group.id,
                  t,
                  group: entry.group,
                  servers: entry.servers,
                  collapsed: collapsedApps[entry.group.id] === true,
                  onToggle: () => setCollapsedApps((previous) => ({ ...previous, [entry.group.id]: !previous[entry.group.id] })),
                  renderServer: (server) => renderServer(server),
                })))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              cardGroups.map((group) => h(AppGroupCard, {
                key: group.app.id,
                t,
                app: group.app,
                servers: group.servers,
                collapsed: collapsedApps[group.app.id] === true,
                onToggle: () => setCollapsedApps((previous) => ({ ...previous, [group.app.id]: !previous[group.app.id] })),
                renderServer: (server) => renderServer(server),
                onRename: (name) => renameApp(group.app, name),
                onRestore: () => renameApp(group.app, null),
                busy: appBusy === group.app.id,
              })),
              singletonRows.length > 0
                ? h('div', { className: 'mcpmm-card mcpmm-group-card', style: styles.listCard },
                  h('div', { style: styles.listHead },
                    h('span', { style: styles.listHeadCell, gridColumn: 'span 2' }, t('apps.independent')),
                    h('span', { style: { ...styles.listHeadCell, textAlign: 'right' } }, t('listHead.actions'))),
                  h('div', { style: styles.table, role: 'table', 'aria-label': t('apps.independent') },
                    singletonRows.map((item) => renderServer(item.server, `${item.app.icon ? `${item.app.icon} ` : ''}${String(item.app.name ?? '')}`))))
                : null),

        h('div', { style: styles.footerNote },
          state.storePath ? h('span', { title: state.storePath }, format(t, 'storePath', { path: state.storePath })) : null,
          state.prefsPath ? h('span', { title: state.prefsPath }, format(t, 'prefsPath', { path: state.prefsPath })) : null,
          h('span', null, t('runtimeOnly')),
          state.tokens && Number(state.tokens.totalTokens) > 0
            ? h('span', { title: t('tokens.note') }, format(t, 'tokens.summary', {
              total: formatTokenAmount(state.tokens.totalTokens),
              count: state.tokens.toolCount ?? 0,
              avg: formatTokenAmount(state.tokens.avgTokensPerTool),
            }))
            : null),

        selection
          ? h(ToolDrawer, {
            t,
            selection,
            onClose: () => setSelection(null),
          })
          : null);
    }

    // ── 市场面板 ─────────────────────────────────────────────────────────────

    const catalogIdOf = (entry) => (entry?.sourceId ? `${entry.sourceId}:${entry.id}` : String(entry?.id ?? ''));

    function MarketPanel({ t, onChanged }) {
      const [phase, setPhase] = React.useState('loading');
      const [entries, setEntries] = React.useState([]);
      const [sources, setSources] = React.useState([]);
      const [fromCache, setFromCache] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [query, setQuery] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [vars, setVars] = React.useState({});
      const [openVars, setOpenVars] = React.useState('');
      const [sourceUrl, setSourceUrl] = React.useState('');
      const [sourceLabel, setSourceLabel] = React.useState('');
      const [sourceBusy, setSourceBusy] = React.useState(false);
      const [sourcesOpen, setSourcesOpen] = React.useState(false);
      const mounted = React.useRef(true);

      React.useEffect(() => () => { mounted.current = false; }, []);

      const load = React.useCallback(async (refresh) => {
        setPhase('loading');
        try {
          const payload = await api.action('marketList', { refresh: refresh === true });
          if (!mounted.current) return;
          setEntries(Array.isArray(payload?.entries) ? payload.entries : []);
          setSources(Array.isArray(payload?.sources) ? payload.sources : []);
          setFromCache(payload?.fromCache === true);
          setPhase('ready');
        } catch (error) {
          if (!mounted.current) return;
          setEntries([]);
          setSources([]);
          setPhase('error');
          setMessage({ kind: 'error', text: String(error?.message ?? error) });
        }
      }, []);

      React.useEffect(() => { load(false); }, [load]);

      const install = async (entry) => {
        const id = catalogIdOf(entry);
        if (entry.needsVariables === true && openVars !== id) {
          setOpenVars(id);
          return;
        }
        setBusy(id);
        try {
          await api.action('marketInstall', { catalogId: id, variables: vars[id] ?? {} });
          if (mounted.current) setMessage({ kind: 'ok', text: format(t, 'market.installOk', { name: entry.name }) });
          setOpenVars('');
          onChanged?.();
          await load(false);
        } catch (error) {
          if (mounted.current) setMessage({ kind: 'error', text: format(t, 'market.installFailed', { message: String(error?.message ?? error) }) });
        } finally {
          if (mounted.current) setBusy('');
        }
      };

      const uninstall = async (entry) => {
        const id = catalogIdOf(entry);
        setBusy(id);
        try {
          await api.action('marketUninstall', { server: entry.installedServerName });
          if (mounted.current) setMessage({ kind: 'ok', text: format(t, 'market.uninstallOk', { name: entry.name }) });
          onChanged?.();
          await load(false);
        } catch (error) {
          if (mounted.current) setMessage({ kind: 'error', text: String(error?.message ?? error) });
        } finally {
          if (mounted.current) setBusy('');
        }
      };

      const addSource = async () => {
        const url = sourceUrl.trim();
        if (url === '') return;
        setSourceBusy(true);
        try {
          await api.action('marketAddSource', { url, ...(sourceLabel.trim() !== '' ? { label: sourceLabel.trim() } : {}) });
          if (mounted.current) {
            setSourceUrl('');
            setSourceLabel('');
            setMessage({ kind: 'ok', text: t('market.sourcesTitle') });
          }
          await load(true);
        } catch (error) {
          if (mounted.current) setMessage({ kind: 'error', text: String(error?.message ?? error) });
        } finally {
          if (mounted.current) setSourceBusy(false);
        }
      };

      const removeSource = async (source) => {
        setSourceBusy(true);
        try {
          await api.action('marketRemoveSource', { url: source.url });
          await load(true);
        } catch (error) {
          if (mounted.current) setMessage({ kind: 'error', text: String(error?.message ?? error) });
        } finally {
          if (mounted.current) setSourceBusy(false);
        }
      };

      const needle = query.trim().toLowerCase();
      const visible = needle === ''
        ? entries
        : entries.filter((entry) => [entry.name, entry.id, entry.vendor, entry.summary, entry.category, ...(entry.tags ?? [])]
          .filter((item) => typeof item === 'string')
          .some((item) => item.toLowerCase().includes(needle)));

      const messageStyle = message?.kind === 'error'
        ? { ...styles.notice, color: 'var(--dsw-alias-state-error-primary, #d0563b)', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d0563b) 12%, transparent)' }
        : styles.notice;

      const iconOf = (entry) => {
        const icon = typeof entry?.icon === 'string' ? entry.icon.trim() : '';
        if (icon === '') return null;
        if (/^https?:\/\//i.test(icon)) {
          return h('img', {
            src: icon, alt: '', loading: 'lazy',
            style: { width: '26px', height: '26px', flex: '0 0 auto', borderRadius: '7px', objectFit: 'cover' },
          });
        }
        return h('span', { style: styles.marketAvatar, 'aria-hidden': 'true' }, icon.slice(0, 2));
      };

      const card = (entry) => {
        const id = catalogIdOf(entry);
        const isBusy = busy === id;
        const monogram = String(entry.name ?? entry.id ?? '?').trim().slice(0, 1).toUpperCase();
        return h('div', { key: id, className: 'mcpmm-market-card', style: styles.marketCard },
          h('div', { style: styles.marketCardHead },
            iconOf(entry) ?? h('span', { style: styles.marketAvatar, 'aria-hidden': 'true' }, monogram),
            h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: '0', flex: '1 1 auto' } },
              h('div', { style: styles.rowNameLine },
                h('span', { style: styles.marketName, title: id }, entry.name),
                entry.installed === true ? h(Tag, null, t('market.installed')) : null),
              typeof entry.vendor === 'string' && entry.vendor !== ''
                ? h('span', { style: styles.marketVendor, title: entry.vendor }, entry.vendor)
                : null)),
          typeof entry.summary === 'string' && entry.summary !== ''
            ? h('p', { style: styles.marketSummary, title: entry.summary }, entry.summary)
            : null,
          (typeof entry.category === 'string' && entry.category !== '') || entry.requiresAuth === true
            ? h('div', { style: styles.filterChips },
              typeof entry.category === 'string' && entry.category !== '' ? h(Tag, null, entry.category) : null,
              entry.requiresAuth === true ? h(Tag, { title: t('market.needsAuth') }, t('market.needsAuth')) : null)
            : null,
          entry.installed !== true && entry.needsVariables === true && openVars === id
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
              (entry.promptVariables ?? []).map((item) => h('input', {
                key: item.key,
                style: { ...styles.input, height: '26px', fontSize: '11.5px' },
                value: vars[id]?.[item.key] ?? item.default ?? '',
                placeholder: item.placeholder ?? format(t, 'market.variablePlaceholder', { key: item.label ?? item.key }),
                'aria-label': item.label ?? item.key,
                onChange: (event) => setVars((previous) => ({ ...previous, [id]: { ...(previous[id] ?? {}), [item.key]: event.target.value } })),
              })))
            : null,
          h('div', { style: styles.marketFoot },
            entry.installed === true
              ? h('button', {
                type: 'button', className: 'mcpmm-btn', style: styles.rowButton, disabled: isBusy,
                onClick: () => uninstall(entry),
              }, isBusy ? '…' : t('market.uninstall'))
              : h('button', {
                type: 'button', className: 'mcpmm-btn mcpmm-btn--primary', style: styles.primaryButton, disabled: isBusy,
                onClick: () => install(entry),
              }, isBusy ? t('market.installing') : t('market.install')),
            h('span', { style: styles.marketSpacer }),
            typeof entry.homepage === 'string' && entry.homepage !== ''
              ? h('a', { href: entry.homepage, target: '_blank', rel: 'noreferrer', style: styles.link }, t('market.homepage'))
              : null,
            entry.version ? h('span', { style: styles.rowMetaText }, format(t, 'market.version', { version: entry.version })) : null));
      };


      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: styles.headerMain },
          h('div', { style: styles.headerText },
            h('h3', { style: styles.title }, t('market.title')),
            h('p', { style: styles.subtitle }, t('market.subtitle')))),
        h('div', { style: styles.toolbar },
          h('input', {
            style: { ...styles.input, flex: '1 1 220px' },
            value: query,
            placeholder: t('market.search'),
            'aria-label': t('market.search'),
            onChange: (event) => setQuery(event.target.value),
          }),
          h('div', { style: styles.inlineRow },
            h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => load(true) }, t('market.refresh')),
            h('button', { type: 'button', className: 'mcpmm-btn', style: styles.button, onClick: () => setSourcesOpen((value) => !value) }, `${t('market.sourcesTitle')} (${sources.length})`))),
        fromCache ? h('p', { style: styles.hint }, t('market.fromCache')) : null,
        message ? h('p', { role: 'status', style: messageStyle }, message.text) : null,
        phase === 'loading'
          ? h('p', { style: styles.hint }, t('loading'))
          : phase === 'error'
            ? h('p', { style: styles.error }, t('errorApi'))
            : visible.length === 0
              ? h('p', { style: styles.hint }, entries.length === 0 ? t('market.noEntries') : t('market.empty'))
              : h('div', { style: styles.marketGrid }, visible.map(card)),
        sourcesOpen
          ? h('div', { style: { ...styles.groupCard, display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('h4', { style: styles.panelTitle }, t('market.sourcesTitle')),
            h('p', { style: styles.hint }, t('market.sourcesHint')),
            sources.map((source) => h('div', { key: source.url, style: styles.inlineRow },
              h('span', { style: styles.rowMetaChip }, source.label ?? source.id),
              h('span', { style: styles.rowMetaText }, format(t, 'market.sourceCount', { count: source.count ?? 0 })),
              source.error ? h('span', { style: styles.error }, format(t, 'market.sourceFailed', { message: source.error })) : null,
              source.custom === true
                ? h('button', { type: 'button', className: 'mcpmm-link', style: styles.link, onClick: () => removeSource(source) }, t('market.removeSource'))
                : null)),
            h('div', { style: styles.inlineRow },
              h('input', {
                style: { ...styles.input, flex: '1 1 260px' },
                value: sourceUrl,
                placeholder: t('market.addSourceUrl'),
                'aria-label': t('market.addSourceUrl'),
                onChange: (event) => setSourceUrl(event.target.value),
              }),
              h('input', {
                style: { ...styles.input, flex: '0 1 160px' },
                value: sourceLabel,
                placeholder: t('market.addSourceLabel'),
                'aria-label': t('market.addSourceLabel'),
                onChange: (event) => setSourceLabel(event.target.value),
              }),
              h('button', {
                type: 'button', className: 'mcpmm-btn', style: styles.button, disabled: sourceBusy,
                onClick: addSource,
              }, t('market.addSource'))))
          : null);
    }

    // ── 左侧栏入口 + 主区页面 ────────────────────────────────────────────────

    const PANEL_ID = 'mcp-hub';

    function HubIcon({ size }) {
      const px = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 20;
      return h('svg', {
        width: px, height: px, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 3, width: 7, height: 7, rx: 1.6 }),
      h('rect', { x: 14, y: 3, width: 7, height: 7, rx: 1.6 }),
      h('rect', { x: 3, y: 14, width: 7, height: 7, rx: 1.6 }),
      h('rect', { x: 14, y: 14, width: 7, height: 7, rx: 1.6 }),
      h('path', { d: 'M10 6.5h4M10 17.5h4M6.5 10v4M17.5 10v4' }));
    }

    function HubPage({ t }) {
      const [tab, setTab] = React.useState('list');
      const [refreshToken, setRefreshToken] = React.useState(0);
      const tabBar = h('div', { className: 'mcpmm-tabs', style: styles.tabBar, role: 'tablist', 'aria-label': t('panel.title') },
        [['list', t('tabs.list')], ['market', t('tabs.market')]].map(([value, label]) => h('button', {
          key: value,
          type: 'button',
          role: 'tab',
          'aria-selected': tab === value,
          className: 'mcpmm-tab',
          style: tab === value ? { ...styles.tab, ...styles.tabActive } : styles.tab,
          onClick: () => setTab(value),
        }, label)));
      return h('div', { className: 'mcpmm-root mcpmm-hub', style: styles.hub },
        h(StyleTag, null),
        tabBar,
        h('div', { className: 'mcpmm-scroll', style: styles.hubScroll },
          h('div', { style: styles.hubInner },
            tab === 'market'
              ? h(MarketPanel, { t, onChanged: () => setRefreshToken((value) => value + 1) })
              : h(McpManagerSection, { t, refreshToken }))));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const flatZh = flattenDictionary(zh);
        const flatEn = flattenDictionary(en);
        ctx.effect(() => ctx.locale.register(NS, { zh: flatZh, en: flatEn }), 'dsh-mcp-depot: dictionaries');
        const t = ctx.locale.bind(NS);
        const Section = (props) => h(McpManagerSection, { ...props, t: props?.t ?? t });
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'mcp-hub',
          order: 20,
          label: () => t('nav.label'),
          locale: NS,
        }, Section));
        // 左侧栏入口：注册的是「图标」，点开后主区渲染 HubPage。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 24,
          label: () => t('panel.label'),
          locale: NS,
        }, HubIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, (props) => h(HubPage, { ...props, t: props?.t ?? t })));
      },
    };
  },
});
