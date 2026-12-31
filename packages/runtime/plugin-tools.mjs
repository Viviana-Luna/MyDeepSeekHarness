/**
 * 插件转换器 Agent 工具注册模块：在后台 Runtime 将源码准备、验证、安装与列表查询能力
 * 注册到现有 `ctx.tools` 工具表，复用权限门禁、审批弹窗与中止信号。
 * 不持有独立进程或持久句柄；工具随所属 Cordis 插件作用域自动卸载。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

const CONVERTER_TOOL_NAMES = new Set([
  'converter_prepare',
  'converter_validate',
  'converter_install',
  'converter_list',
])

const JSON_TOOL_OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

const PREPARE_NEXT_STEP_HINT =
  '请先读取源码并实际改写。提供 mydsh.plugin.json、tsconfig.json 和 package.json.mydshBuild；使用 @mydsh/sdk 与 @mydsh/ui 公开接口。静态验证成功后还需检查用户要求的实际功能。'

function assertInternalAgent(exec) {
  if (!exec.agent) {
    throw new Error('插件转换工具只能由 MyDSH 内部 Agent 调用。')
  }
  exec.signal.throwIfAborted()
}

function readRequiredSourceField(args, key) {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`插件来源缺少字段：${key}`)
  }
  return value
}

function resolveConverterSource(args) {
  if (args.kind === 'local') {
    return { kind: 'local', path: readRequiredSourceField(args, 'path') }
  }
  if (args.kind === 'git') {
    return {
      kind: 'git',
      url: readRequiredSourceField(args, 'url'),
      ref: readRequiredSourceField(args, 'ref'),
    }
  }
  return {
    kind: 'npm',
    name: readRequiredSourceField(args, 'name'),
    version: readRequiredSourceField(args, 'version'),
  }
}

function createPrepareTool(services) {
  return defineTool({
    name: 'converter_prepare',
    description:
      '为用户指定的插件准备独立源码副本。此工具不会自动兼容或重写代码。返回目录后，你必须用普通文件读取和编辑工具分析源码，按 MyDSH SDK 重写后台服务、界面插槽及清单，再调用 converter_validate。不能修改原插件、MyDSH 核心或假称所有官方插件都受支持。',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: ['local', 'git', 'npm'],
        description: '来源类型。',
      },
      path: { type: 'string', description: '本地源码目录，kind=local 时必填。' },
      url: { type: 'string', description: '不含凭据的 HTTPS Git 仓库地址。' },
      ref: { type: 'string', description: 'Git 提交、标签或分支；会记录解析后的固定提交。' },
      name: { type: 'string', description: 'npm 包名。' },
      version: { type: 'string', description: 'npm 精确版本，不接受 latest 或范围。' },
    },
    output: JSON_TOOL_OUTPUT,
    async execute(args, exec) {
      assertInternalAgent(exec)
      const source = resolveConverterSource(args)
      const record = await services.converter.prepare(source, exec.signal)
      return { ...record, nextStep: PREPARE_NEXT_STEP_HINT }
    },
  })
}

function createValidateTool(services) {
  return defineTool({
    name: 'converter_validate',
    description:
      '对已经由你修改的插件执行真实 TypeScript 检查、构建和语法验证，生成带来源记录的 MyDSH 插件产物。此工具不会进行 AI 重写，也不会证明业务功能正确。错误需要继续修复源码；不能跳过验证安装。',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'converter_prepare 返回的任务标识。',
      },
    },
    output: JSON_TOOL_OUTPUT,
    execute(args, exec) {
      assertInternalAgent(exec)
      return services.converter.validate(args.id, exec.signal)
    },
  })
}

function createInstallTool(services) {
  return defineTool({
    name: 'converter_install',
    description:
      '将已验证、未再次修改的转换产物交给插件管理器安装。调用进入现有工具审批流程；必须向用户说明验证结果和已知缺口。安装不会撤销插件之后造成的外部副作用。',
    parameters: {
      id: { type: 'string', required: true, description: '验证成功的转换任务标识。' },
    },
    output: JSON_TOOL_OUTPUT,
    execute(args, exec) {
      assertInternalAgent(exec)
      return services.converter.install(args.id)
    },
  })
}

function createListTool(services) {
  return defineTool({
    name: 'converter_list',
    description:
      '读取 MyDSH 已安装插件的公开清单和现有转换任务，用于检查依赖、继续失败任务和核对安装结果。不会执行插件或修改文件。',
    parameters: {},
    output: JSON_TOOL_OUTPUT,
    async execute(_args, exec) {
      assertInternalAgent(exec)
      return {
        plugins: services.manager.list(),
        conversions: await services.converter.list(),
      }
    },
  })
}

/**
 * 在指定 Cordis 上下文中注册 4 个插件转换工具，并接入内部 Agent 守卫与安装审批钩子。
 * 安装会启用受信任原生代码，因此复用宿主审批流；缺少审批服务时会按宿主策略拒绝。
 * @param {import('@deepseek-ai/cordis').Context} ctx 目标 Cordis 上下文（可为根上下文或隔离工具域）。
 * @param {{ manager: { list(): unknown }; converter: { prepare(source: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>; validate(id: string, signal?: AbortSignal): Promise<unknown>; install(id: string): Promise<unknown>; list(): Promise<unknown> } }} services 插件管理器与转换器服务句柄。
 * @returns {import('@deepseek-ai/cordis').ForkScope} 插件作用域句柄，随宿主释放。
 */
export function installPluginTools(ctx, services) {
  return ctx.plugin({
    name: 'mydsh-plugin-converter-tools',
    inject: ['tools'],
    apply(pluginContext) {
      pluginContext.tools.guard(exec => {
        if (CONVERTER_TOOL_NAMES.has(exec.name) && !exec.agent) {
          return '插件转换工具仅供 MyDSH 内部 Agent 使用。'
        }
        return undefined
      })

      pluginContext.on('tools/pre-execute', async (exec, next) => {
        const decision = await next()
        if (decision.kind !== 'allow' || exec.name !== 'converter_install') {
          return decision
        }
        return {
          kind: 'ask',
          reason: '安装此转换产物后，插件将作为受信任代码在 MyDSH 中运行。请确认安装。',
        }
      })

      const definitions = [
        createPrepareTool(services),
        createValidateTool(services),
        createInstallTool(services),
        createListTool(services),
      ]
      for (const definition of definitions) {
        pluginContext.tools.register(definition)
      }
    },
  })
}
