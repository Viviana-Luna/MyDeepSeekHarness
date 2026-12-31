/**
 * 二级受控 CLI 的命令目录与动态帮助渲染器：维护领域子命令到工具名的映射表、外部 ACP 能力域白名单，
 * 并基于真实工具 JSON Schema 生成顶层、领域级与子命令级手册。
 * 无状态纯模块，可供后台 Runtime 与 CLI 客户端子进程共同引用。
 */
/** 二级 CLI 参数解析与帮助渲染所需的工具 Schema 最小只读视图。 */
export interface CliToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
}

/** 单个二级 CLI 子命令条目。 */
export interface CliActionEntry {
  readonly action: string
  readonly toolName: string
  readonly summary: string
}

/** 二级 CLI 的能力领域分组定义。 */
export interface CliDomainSpec {
  readonly domain: string
  readonly summary: string
  /** 是否由 `@mydsh/desktop-services` 在核心 `roster.json` 启动后动态注册。 */
  readonly dynamicDesktopService?: boolean
  readonly actions: readonly CliActionEntry[]
}

/** 允许按域向外部 ACP 会话开放的工具分组标识（显式排除 plugin 与内部自省工具）。 */
export type ExternalToolDomain =
  'database' | 'ssh' | 'browser' | 'computer' | 'sessions' | 'subagents' | 'github' | 'media'

/** 可面向外部 ACP 会话按需开放的全部能力域清单。 */
export const EXTERNAL_TOOL_DOMAINS: readonly ExternalToolDomain[] = [
  'database',
  'ssh',
  'browser',
  'computer',
  'sessions',
  'subagents',
  'github',
  'media',
]

/** MyDSH 二级受控 CLI 的完整领域与动作注册表。 */
export const CLI_DOMAINS: readonly CliDomainSpec[] = [
  {
    domain: 'db',
    summary: '数据库连接发现、结构查看、只读 SQL 查询与受控变更（MySQL/MariaDB/PostgreSQL/SQLite）',
    actions: [
      {
        action: 'list',
        toolName: 'database_connections_list',
        summary: '列出开放给模型的数据库连接与权限',
      },
      {
        action: 'schema',
        toolName: 'database_schema',
        summary: '查看库、表、字段、索引或外键结构',
      },
      {
        action: 'query',
        toolName: 'database_query',
        summary: '执行只读 SQL 查询（支持 --sql-stdin）',
      },
      {
        action: 'mutate',
        toolName: 'database_mutate',
        summary: '执行需要确认的数据修改或结构变更 SQL',
      },
    ],
  },
  {
    domain: 'ssh',
    summary: '已授权 SSH 主机发现、远程 SFTP 目录/文件读写与受控命令执行',
    actions: [
      {
        action: 'list',
        toolName: 'ssh_connections_list',
        summary: '列出开放给模型的 SSH 主机连接',
      },
      { action: 'ls', toolName: 'ssh_list_dir', summary: '列出远程目录条目' },
      { action: 'read', toolName: 'ssh_read_file', summary: '按行读取远程文本文件' },
      { action: 'write', toolName: 'ssh_write_file', summary: '写入或覆盖远程文本文件（需审批）' },
      { action: 'exec', toolName: 'ssh_exec', summary: '在远程主机执行受控命令' },
    ],
  },
  {
    domain: 'browser',
    summary: '内置隔离浏览器与外置 Chrome/Edge（统一 CDP）自动化控制',
    actions: [
      {
        action: 'status',
        toolName: 'browser_status',
        summary: '查看浏览器启用状态、授权域名与接管态',
      },
      { action: 'tabs', toolName: 'browser_tabs', summary: '列出、新建、切换或关闭受管标签页' },
      { action: 'navigate', toolName: 'browser_navigate', summary: '导航、刷新或前进/后退页面' },
      {
        action: 'snapshot',
        toolName: 'browser_snapshot',
        summary: '提取可交互元素快照与 @eN 引用编号',
      },
      { action: 'click', toolName: 'browser_click', summary: '按 @eN 引用点击页面元素' },
      { action: 'type', toolName: 'browser_type', summary: '向页面输入框填入文本' },
      { action: 'press-key', toolName: 'browser_press_key', summary: '向当前页面发送按键' },
      { action: 'select', toolName: 'browser_select', summary: '选择下拉框选项' },
      { action: 'scroll', toolName: 'browser_scroll', summary: '滚动页面或指定元素' },
      { action: 'wait', toolName: 'browser_wait', summary: '等待页面文本出现或固定毫秒数' },
      {
        action: 'diagnostics',
        toolName: 'browser_diagnostics',
        summary: '读取当前标签页脱敏后的 Console 日志与网络请求摘要',
      },
      {
        action: 'screenshot',
        toolName: 'browser_screenshot',
        summary: '截取网页画面并返回本地图片路径',
      },
    ],
  },
  {
    domain: 'computer',
    summary: '系统级桌面窗口截图、聚焦与键鼠操控（macOS / Windows）',
    actions: [
      {
        action: 'status',
        toolName: 'computer_status',
        summary: '查看系统权限、显示器与可见窗口列表',
      },
      {
        action: 'screenshot',
        toolName: 'computer_screenshot',
        summary: '截取屏幕或后台窗口并返回图片路径',
      },
      { action: 'focus-window', toolName: 'computer_focus_window', summary: '聚焦并锁定目标窗口' },
      { action: 'click', toolName: 'computer_click', summary: '点击屏幕或后台窗口坐标' },
      { action: 'drag', toolName: 'computer_drag', summary: '按住拖放鼠标从起点到终点' },
      { action: 'scroll', toolName: 'computer_scroll', summary: '在目标坐标执行滚轮滚动' },
      { action: 'type', toolName: 'computer_type', summary: '向当前焦点窗口输入文本' },
      { action: 'key', toolName: 'computer_key', summary: '发送系统按键或快捷键组合' },
    ],
  },
  {
    domain: 'sessions',
    summary: '跨引擎只读会话查询：按 Session ID 读取原生或 ACP 会话的受限摘要与近期对话',
    dynamicDesktopService: true,
    actions: [
      {
        action: 'read',
        toolName: 'read_session',
        summary: '按 Session ID 读取指定原生或 ACP 会话的摘要、关键轮次与 Plan',
      },
    ],
  },
  {
    domain: 'subagents',
    summary: '受控原生子代理编排：列出可用预设/模型、派生原生子代理、查询状态/等待结果、追问与中止',
    dynamicDesktopService: true,
    actions: [
      {
        action: 'list-options',
        toolName: 'native_subagent_list_options',
        summary: '只读查询可用的原生 Agent 预设、已配置模型及当前嵌套与并发余量',
      },
      {
        action: 'spawn',
        toolName: 'native_subagent_spawn',
        summary: '派生一个受控原生子代理执行独立子任务（支持指定预设与模型）',
      },
      {
        action: 'status',
        toolName: 'native_subagent_status',
        summary: '查看指定原生子代理的实时状态、进度步骤或阻塞等待结果',
      },
      {
        action: 'message',
        toolName: 'native_subagent_message',
        summary: '向仍在运行或可续聊的原生子代理发送补充指令',
      },
      {
        action: 'cancel',
        toolName: 'native_subagent_cancel',
        summary: '立即中止指定原生子代理并释放其后台资源',
      },
    ],
  },
  {
    domain: 'github',
    summary:
      '受控 GitHub 协作：只读查询 PR/Diff/Checks/Issue，写操作经人工审批执行，Token 全程由后台持有',
    dynamicDesktopService: true,
    actions: [
      { action: 'prs', toolName: 'github_list_prs', summary: '列出当前仓库的 Pull Requests' },
      {
        action: 'pr',
        toolName: 'github_get_pr',
        summary: '读取指定 PR 的详情、文件 Diff 与审阅记录',
      },
      {
        action: 'checks',
        toolName: 'github_get_checks',
        summary: '查看指定 PR 的 CI Checks 状态与失败日志',
      },
      { action: 'issues', toolName: 'github_list_issues', summary: '列出当前仓库的 Issues' },
      { action: 'issue', toolName: 'github_get_issue', summary: '读取指定 Issue 详情与评论' },
      {
        action: 'create-pr',
        toolName: 'github_create_pr',
        summary: '创建 Pull Request（需人工审批）',
      },
      {
        action: 'review-pr',
        toolName: 'github_review_pr',
        summary: '发表 PR Review（需人工审批）',
      },
      {
        action: 'comment-issue',
        toolName: 'github_comment_issue',
        summary: '在 Issue/PR 下发表评论（需人工审批）',
      },
    ],
  },
  {
    domain: 'media',
    summary: '多模态图片生成与参考图修图（复用 MyDSH「设置 → 模型」已配置的生图模型）',
    dynamicDesktopService: true,
    actions: [
      {
        action: 'generate',
        toolName: 'generate_image',
        summary: '按提示词生成图片，或基于参考图进行局部修改与微调',
      },
    ],
  },
  {
    domain: 'plugin',
    summary: 'MyDSH 原生插件与预设开发：Cordis 接口自省、转换准备、构建验证与安装',
    actions: [
      { action: 'list', toolName: 'converter_list', summary: '查看已安装插件清单与现有转换任务' },
      {
        action: 'prepare',
        toolName: 'converter_prepare',
        summary: '为本地/Git/npm 插件准备独立转换目录',
      },
      {
        action: 'validate',
        toolName: 'converter_validate',
        summary: '对改写后的插件执行类型检查与构建验证',
      },
      {
        action: 'install',
        toolName: 'converter_install',
        summary: '经用户审批安装已验证的转换产物',
      },
      {
        action: 'inspect',
        toolName: 'cordis_inspect',
        summary: '列出宿主与前端公开的 Cordis 自省提供方，或查询指定接口契约',
      },
    ],
  },
]

const CLI_DOMAIN_TO_EXTERNAL: Readonly<Record<string, ExternalToolDomain>> = {
  db: 'database',
  ssh: 'ssh',
  browser: 'browser',
  computer: 'computer',
  sessions: 'sessions',
  subagents: 'subagents',
  github: 'github',
  media: 'media',
}

function buildCatalogIndexes(domains: readonly CliDomainSpec[]) {
  const byDomain = new Map<string, CliDomainSpec>()
  const byDomainAction = new Map<string, string>()
  const externalByTool = new Map<string, ExternalToolDomain>()

  for (const spec of domains) {
    byDomain.set(spec.domain, spec)
    const externalDomain = CLI_DOMAIN_TO_EXTERNAL[spec.domain]
    for (const entry of spec.actions) {
      byDomainAction.set(`${spec.domain}:${entry.action}`, entry.toolName)
      if (externalDomain !== undefined) {
        externalByTool.set(entry.toolName, externalDomain)
      }
    }
  }

  return { byDomain, byDomainAction, externalByTool }
}

const CATALOG_INDEXES = buildCatalogIndexes(CLI_DOMAINS)

function toKebabOption(fieldName: string): string {
  const kebab = fieldName
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replaceAll('_', '-')
    .toLowerCase()
  return `--${kebab}`
}

function describeSchemaType(prop: Record<string, unknown>): string {
  if (Array.isArray(prop.enum)) {
    return prop.enum.map(item => JSON.stringify(item)).join(' | ')
  }
  if (Array.isArray(prop.oneOf)) {
    return prop.oneOf
      .map(branch => {
        if (typeof branch === 'object' && branch !== null && 'type' in branch) {
          return String((branch as { type: unknown }).type)
        }
        return 'json'
      })
      .join(' | ')
  }
  return typeof prop.type === 'string' ? prop.type : 'json'
}

/**
 * 解析工具名称对应的外部可开放能力域。
 * 插件转换器与 Cordis 自省工具刻意不纳入外部域，返回 `undefined` 以阻止外部 ACP 代理越权调用。
 */
export function resolveExternalToolDomain(toolName: string): ExternalToolDomain | undefined {
  return CATALOG_INDEXES.externalByTool.get(toolName)
}

/** 根据领域名称查找对应的二级 CLI 分组规格。 */
export function findCliDomain(domain: string): CliDomainSpec | undefined {
  return CATALOG_INDEXES.byDomain.get(domain)
}

/** 根据领域名称与动作子命令查找底层工具名。 */
export function resolveCliToolName(domain: string, action: string): string | undefined {
  return CATALOG_INDEXES.byDomainAction.get(`${domain}:${action}`)
}

/** 渲染 `mydsh --help` 顶层命令概览手册。 */
export function renderRootHelp(): string {
  const lines = [
    'MyDSH 受控二级能力命令行（仅在模型 Shell 会话内通过本地 IPC 调用宿主服务）',
    '',
    '用法：',
    '  mydsh --help',
    '  mydsh <domain> --help',
    '  mydsh <domain> <action> --help',
    '  mydsh <domain> <action> [--flag value ...] [--json \'{"key":"value"}\'] [--json-stdin]',
    '  mydsh call <tool_name> [--flag value ...] [--json \'{"key":"value"}\'] [--json-stdin]',
    '',
    '可用领域（Domains）：',
    ...CLI_DOMAINS.map(item => `  ${item.domain.padEnd(10)} ${item.summary}`),
    '',
    '参数传递提示：',
    '  - 普通字段可直接传 --kebab-case（如 --connection-id local）或原字段名（--connection_id local）；值以 -- 开头时请使用 --flag=value',
    '  - 多行 SQL、脚本或带复杂引号的文本建议通过管道传入：--<字段名>-stdin 或 --json-stdin',
    '  - 涉及数据库写入、SSH 写入/执行、桌面操控或插件安装的命令会触发界面审批，请留足命令超时时间',
  ]
  return lines.join('\n')
}

/** 渲染指定领域的动作子命令列表帮助文本；未知领域返回 `undefined`。 */
export function renderDomainHelp(domain: string): string | undefined {
  const spec = CATALOG_INDEXES.byDomain.get(domain)
  if (!spec) return undefined
  const lines = [
    `mydsh ${spec.domain} — ${spec.summary}`,
    '',
    `用法：mydsh ${spec.domain} <action> [options]`,
    '',
    '子命令（Actions）：',
    ...spec.actions.map(
      entry => `  ${entry.action.padEnd(16)} ${entry.summary}（对应 ${entry.toolName}）`,
    ),
    '',
    `查看具体参数：mydsh ${spec.domain} <action> --help`,
  ]
  return lines.join('\n')
}

/** 根据目标工具的真实参数 Schema 渲染单条子命令的参数说明手册。 */
export function renderActionHelp(invocationLabel: string, schema: CliToolSchema): string {
  const rawParams = schema.parameters as {
    properties?: Record<string, Record<string, unknown>>
    required?: readonly string[]
  }
  const properties = rawParams.properties ?? {}
  const requiredSet = new Set(rawParams.required ?? [])
  const fieldNames = Object.keys(properties)

  const optionLines: string[] = []
  if (fieldNames.length === 0) {
    optionLines.push('  （无业务参数）')
  } else {
    for (const key of fieldNames) {
      const prop = properties[key] ?? {}
      const reqLabel = requiredSet.has(key) ? '必填' : '可选'
      optionLines.push(`  ${toKebabOption(key)} <${describeSchemaType(prop)}> [${reqLabel}]`)
      if (typeof prop.description === 'string' && prop.description.length > 0) {
        optionLines.push(`      ${prop.description}`)
      }
    }
  }

  return [
    `${invocationLabel}（工具：${schema.name}）`,
    '',
    schema.description,
    '',
    `用法：${invocationLabel} [options]`,
    '',
    '参数（Options）：',
    ...optionLines,
    '',
    '通用选项：',
    '  --json <json>         直接传入完整 JSON 参数对象',
    '  --json-stdin          从标准输入读取完整 JSON 参数对象',
    '  --<field>-stdin       从标准输入读取单字段原始文本（如 --sql-stdin、--content-stdin）',
  ].join('\n')
}
