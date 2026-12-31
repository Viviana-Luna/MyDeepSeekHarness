/**
 * 插件真实转换验收辅助与工作进程模块：提供来源摘要计算、模型配置读取脱敏、
 * Renderer 夹具模板、提示词构造以及运行在 `utilityProcess` 内的隔离转换工作进程。
 * 工作进程拥有 Cordis 上下文、插件转换服务与挂起 Remote 请求，退出时统一回收。
 */
/* oxlint-disable unicorn/require-post-message-target-origin -- Electron ParentPort 不使用浏览器 targetOrigin。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 插件转换验收使用的目标插件标识。 */
export const PLUGIN_ID = 'converted-files'

/** 插件转换验收使用的隔离会话标识。 */
export const SESSION_ID = 'mydsh-plugin-conversion-verification'

/** 真实模型验收允许调用的工具白名单。 */
export const ALLOWED_TOOLS = [
  'read',
  'write',
  'edit',
  'converter_prepare',
  'converter_validate',
  'converter_install',
  'converter_list',
]

/** 真实模型验收的请求次数、Token 与时长预算上限。 */
export const CONVERSION_BUDGET = {
  requests: 6,
  tokens: 40_000,
  output: 6_000,
  milliseconds: 360_000,
}

const APPROVED_MODEL_ENDPOINT = 'https://api.commandcode.ai/provider/v1'
const EXCLUDED_ROSTER_IDS = new Set([
  'session-title-llm',
  'agent-instructions',
  'agent-presets',
  'skill-filesystem',
  'shell-env',
  'llm-retry',
])

/**
 * 计算来源插件目录的确定性 SHA-256 摘要（跳过 `node_modules` 与 `.git` 且拒绝符号链接）。
 * @param {string} directory 来源插件目录的绝对路径。
 * @returns {Promise<string>} 十六进制摘要字符串。
 */
export async function computeSourceDigest(directory) {
  const hash = createHash('sha256')
  async function walk(current) {
    const entries = (await readdir(current, { withFileTypes: true })).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )
    /* oxlint-disable no-await-in-loop -- 必须按确定性排序顺序依次写入哈希流。 */
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const target = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(target)
        continue
      }
      assert(entry.isFile(), '原插件不能包含符号链接')
      hash.update(relative(directory, target))
      hash.update(await readFile(target))
    }
    /* oxlint-enable no-await-in-loop */
  }
  await walk(directory)
  return hash.digest('hex')
}

async function readDshYaml(repository, basename) {
  const { parse } = createRequire(join(repository, 'package.json'))('yaml')
  const text = await readFile(join(homedir(), '.dsh', basename), 'utf8')
  try {
    return parse(text)
  } catch {
    throw new Error('已有 DSH 配置格式无效；为保护凭据，不输出原始行。')
  }
}

/**
 * 解析转换验收所需的模型路由与凭据；`setupOnly` 模式下使用离线占位配置，不读取 `~/.dsh`。
 * @param {{ repository: string, setupOnly: boolean }} options 仓库根目录与模式标记。
 */
export async function resolveConversionModelConfig({ repository, setupOnly }) {
  const settings = setupOnly
    ? {
        'agent-default-model': { provider: 'mydsh-check-unused', model: 'unused' },
        'llm-pi-ai': {
          providers: {
            'mydsh-check-unused': {
              api: 'openai-completions',
              baseURL: 'https://example.invalid',
              apiKeyEnv: 'MYDSH_CHECK_UNUSED',
              models: [{ id: 'unused', contextWindow: 1_000_000 }],
            },
          },
        },
      }
    : await readDshYaml(repository, 'settings.yaml')

  const selected = settings['agent-default-model']
  const configured = settings['llm-pi-ai']?.providers?.[selected?.provider]
  assert(configured && selected?.model, '已有默认模型不是本验收支持的 llm-pi-ai 路由')
  const model = configured.models?.find(item => item.id === selected.model)
  assert(model && typeof configured.apiKeyEnv === 'string', '默认模型或凭据引用缺失')
  // 按原始字符串精确校验已授权端点，防止配置漂移导致源码发往未授权地址。
  assert(
    setupOnly || configured.baseURL === APPROVED_MODEL_ENDPOINT,
    `真实模型验收仅允许 ${APPROVED_MODEL_ENDPOINT}`,
  )
  const credentials = setupOnly ? {} : await readDshYaml(repository, '.credentials.yaml')
  const secret = setupOnly
    ? undefined
    : process.env[configured.apiKeyEnv] || credentials.refs?.[configured.apiKeyEnv]
  assert(setupOnly || (typeof secret === 'string' && secret.length > 0), '指定模型的凭据不可用')

  // 仅提取当前选中模型的公开连接字段，避免无关设置或凭据进入隔离运行时。
  const provider = Object.fromEntries(
    ['displayName', 'api', 'baseURL', 'apiKeyEnv', 'compat']
      .filter(key => configured[key] !== undefined)
      .map(key => [key, configured[key]]),
  )
  const endpointUrl = new URL(provider.baseURL)
  assert(
    endpointUrl.protocol === 'https:' && !endpointUrl.username && !endpointUrl.password,
    '验收只支持不含内嵌凭据的 HTTPS 模型地址',
  )
  provider.models = [model]
  provider.defaultMaxTokens = CONVERSION_BUDGET.output
  provider.retryPolicy = { mode: 'normal', maxRetries: 0 }

  return {
    provider,
    providerId: selected.provider,
    modelId: selected.model,
    apiKeyEnv: configured.apiKeyEnv,
    secret,
    reasoningEffort: model.reasoningEfforts?.low !== undefined ? 'low' : undefined,
    redact: value => (secret ? String(value).replaceAll(secret, '[已隐藏凭据]') : String(value)),
  }
}

/**
 * 生成用于 Electron 隐藏窗口的 Renderer 验收脚本源码，加载共享 SDK 与插槽运行时并校验挂载与卸载。
 * @param {{ id: string }} plugin 待验收插件标识对象。
 */
export function buildRendererHarnessSource(plugin) {
  return `import * as React from 'react';import * as ReactDOM from 'react-dom';import {createRoot} from 'react-dom/client';import * as jsx from 'react/jsx-runtime';import * as jsxDev from 'react/jsx-dev-runtime';import * as Cordis from '@deepseek-ai/cordis';import {Provider} from '@umijs/max';import * as sdk from './src/renderer/src/plugins/sdk.ts';import {UiRuntime} from './src/renderer/src/plugins/registry.ts';import {UiRuntimeContext} from './src/renderer/src/plugins/react.tsx';
  const runtime=new UiRuntime();let factory;
  globalThis.__MYDSH_PLUGINS__={define(id,value){if(id!==${JSON.stringify(plugin.id)})throw Error('插件标识错误');factory=value}};
  globalThis.verifyConvertedPlugin=async function(sessionId){
    const module={exports:{}};const shared={'react':React,'react-dom':ReactDOM,'react/jsx-runtime':jsx,'react/jsx-dev-runtime':jsxDev,'@deepseek-ai/cordis':Cordis,'@mydsh/ui':sdk};
    const container=document.createElement('main');document.body.append(container);const root=createRoot(container);
    const snapshot=Object.freeze({selectedSessionId:sessionId}),subscriptions=new Set();let activeViews=0;
    // 会话选择由隔离验收注入；目录文件列表仍必须经过真实 SDK 与后台 Runtime 获取。
    const store={getSnapshot:()=>snapshot,subscribe:listener=>{subscriptions.add(listener);return()=>subscriptions.delete(listener)}};
    const models={workspace:()=>({store})};const h=React.createElement;
    function Probe({View}){React.useEffect(()=>{activeViews++;return()=>{activeViews--}},[]);return h(View)}
    function Modes(){const islands=sdk.useIslands();return sdk.useModes().map(mode=>{const island=islands.find(item=>item.id===mode.mainIslandId);return island?h(Probe,{key:mode.id,View:island.component}):null})}
    async function until(predicate,message){const deadline=Date.now()+10_000;while(!predicate()){if(Date.now()>deadline)throw Error(message);await new Promise(resolve=>setTimeout(resolve,25))}}
    try{
      factory(name=>{if(!(name in shared))throw Error('非共享模块：'+name);return shared[name]},module,module.exports);
      const plugin=module.exports;await runtime.install(${JSON.stringify(plugin.id)},plugin);
      const mounted=runtime.slots.core.entries('modes').length;if(!mounted)throw Error('转换插件未注册模式');
      const listing=await plugin.loadDirectory(sessionId,'.');
      root.render(h(Provider,{models},h(UiRuntimeContext.Provider,{value:runtime},h(Modes))));
      await until(()=>activeViews>0&&container.innerText.includes('验收文件.txt'),'转换模式没有渲染真实文件名');
      const rendered=true;
      await runtime.uninstall(${JSON.stringify(plugin.id)});
      await until(()=>activeViews===0&&subscriptions.size===0&&container.childElementCount===0,'模式卸载后组件或订阅仍然存活');
      return {mounted,released:runtime.slots.core.entries('modes').length,fileFound:listing.entries.some(entry=>entry.name==='验收文件.txt'),rendered,cleaned:true};
    }finally{root.unmount();container.remove();await runtime.dispose()}
  };`
}

/**
 * 返回 `--check-setup` 模式使用的本地前端夹具源码，仅用于验证脚本装配链路。
 */
export function buildSetupFrontendFixture() {
  return `globalThis.__MYDSH_PLUGINS__.define(${JSON.stringify(PLUGIN_ID)},function(require,module,exports){
    const React=require('react'),sdk=require('@mydsh/ui');
    async function loadDirectory(sessionId,path,signal){return sdk.callRemote('workspaceFiles/list',{workspaceFileScopeId:sessionId,path},signal)}
    function Files(){
      const {selectedSessionId}=sdk.useWorkspaceSnapshot();const [entries,setEntries]=React.useState([]),[error,setError]=React.useState('');
      React.useEffect(()=>{const controller=new AbortController();loadDirectory(selectedSessionId,'.',controller.signal).then(value=>{if(!controller.signal.aborted)setEntries(value.entries)},error=>{if(!controller.signal.aborted)setError(error.message)});return()=>controller.abort()},[selectedSessionId]);
      return React.createElement('section',null,error||React.createElement('ul',null,...entries.map(entry=>React.createElement('li',{key:entry.name},entry.name))))
    }
    exports.loadDirectory=loadDirectory;exports.inject=['mydshSlots'];exports.apply=ctx=>{ctx.mydshSlots.registerIsland({id:'files',label:'本地装配夹具',icon:()=>null,component:Files,placements:['main'],scope:'session'});ctx.mydshSlots.registerMode({id:'files',label:'本地装配夹具',icon:()=>null,mainIslandId:'files'})};
  });`
}

function buildConversionPrompt(source) {
  return `执行一次已授权的真实插件转换。只有6次模型请求预算（含当前请求），尽量把独立工具调用并行。将官方 DSH 文件侧栏 ${source} 转换为 MyDSH 前端插件；你必须亲自读取和重写，不能仅提供说明。先 converter_prepare(kind=local,path=上述绝对路径)，只编辑返回源码副本。读取 src/client/index.ts、src/client/face.ts、package.json 了解原始文件浏览目的。
  已知宿主契约：@mydsh/ui 的 callRemote(endpoint,args):Promise<unknown>、useWorkspaceSnapshot().selectedSessionId:string|null；先用 ctx.mydshSlots.registerIsland({id,label,icon,component,placements:['main'],scope:'session',order?}) 注册中央浮岛，再用 ctx.mydshSlots.registerMode({id,label,icon,mainIslandId,order?}) 注册引用该浮岛的模式，icon/component 都是 React 组件，注册自带 Cordis 清理。共享 React 19 与 @deepseek-ai/cordis，入口 export const inject=['mydshSlots']; export function apply(ctx:Context)。
  请实现中文文件侧栏模式，允许浏览目录并显示加载和错误状态。通过真实 callRemote('workspaceFiles/list',{workspaceFileScopeId:sessionId,path}) 获取 {path:string,entries:{name:string,type:'file'|'directory'|'symlink'|'other'}[],truncated:boolean}。必须 export async function loadDirectory(sessionId:string,path:string)，由该函数实际调用该Remote，主组件复用此函数；不得假造文件或数据。useWorkspaceSnapshot提供当前会话，组件请求取消/过期状态要正确释放。无需后台入口，因为文件服务已有。可将旧UI重写为一个 src/mydsh-client.tsx，保留原始源码供对照。
  package.json 重写为简洁独立包（不能遗留workspace依赖），type:module、name:${PLUGIN_ID}、version:1.0.0、mydshBuild:{frontend:'src/mydsh-client.tsx',tsconfigFrontend:'tsconfig.frontend.json'}，不需下载任何额外依赖；React/Cordis/@mydsh/ui及其类型由转换器提供。
  mydsh.plugin.json 必须含 id:'${PLUGIN_ID}',name:'文件侧栏',version:'1.0.0',apiVersion:1,capabilities:['workspace:read']。frontend字段由构建器写入。
  tsconfig.frontend.json 使用 extends:'@mydsh/ui/tsconfig'，include仅新入口，compilerOptions可设skipLibCheck:true（第三方声明）。不得引入@mydsh/sdk后台增补。
  新增源码简体中文注释说明公开接口、异步失效和清理。修改后 converter_validate，失败则读错误修复再次验证。成功必须 converter_install，现有审批通道已授权本次临时安装，然后停止。全部操作只针对本次副本，不可读任何私人配置。总计最多6次模型请求，优先一次写完配置和源码。`
}

async function handleWorkerRemoteRequest({ ctx, message, remoteRequests, send }) {
  const controller = new AbortController()
  remoteRequests.set(message.id, controller)
  try {
    const response = await ctx.connection.createSharedFetchHandler('/api').fetch(
      new Request(`http://mydsh.internal/api/${message.endpoint}`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: message.id,
          method: message.endpoint,
          payload: { args: message.args },
        }),
      }),
    )
    const envelope = await response.json()
    if (!envelope.result.ok) throw new Error(envelope.result.error.message)
    send({ type: 'remote-result', id: message.id, value: envelope.result.value })
  } catch (error) {
    send({ type: 'remote-result', id: message.id, error: error.message })
  } finally {
    remoteRequests.delete(message.id)
  }
}

async function bootConversionContext({ payload, home, seed }) {
  const requirePayload = createRequire(join(payload, 'package.json'))
  const load = name => import(pathToFileURL(requirePayload.resolve(name)).href)
  const [{ Context, FiberState }, { Loader, Group }, { default: Include }, { createUserMessage }] =
    await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/cordis-plugin-loader'),
      load('@deepseek-ai/cordis-plugin-include'),
      load('@deepseek-ai/dsh-llm'),
    ])
  const [{ installPluginResolution }, { installPluginTools }, { createMydshPluginServices }] =
    await Promise.all([
      import(pathToFileURL(join(payload, 'plugin-resolution.js'))),
      import(pathToFileURL(join(payload, 'plugin-tools.js'))),
      import(pathToFileURL(join(payload, 'services/plugins.js'))),
    ])
  await mkdir(join(home, 'data'), { recursive: true })
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(`${payload}/`).href
  ctx.provide('dshHomePath', (...parts) => join(home, 'data', ...parts))
  const hooks = installPluginResolution(payload, home)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group

  // 排除个人 Skills、自动标题等附加模型调用，确保只执行本次隔离转换任务。
  const roster = JSON.parse(await readFile(join(payload, 'roster.json'), 'utf8')).filter(
    row => !EXCLUDED_ROSTER_IDS.has(row.id),
  )
  roster.push({ id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' })
  roster.find(row => row.id === 'credentials').config = {
    path: join(home, 'config/credentials.yaml'),
  }
  roster.find(row => row.id === 'settings').config = { path: join(home, 'data/settings.yaml') }
  roster.find(row => row.id === 'llm-pi-ai').config = {
    providers: { [seed.providerId]: seed.provider },
  }
  await ctx.loader.root.update(roster)
  await ctx.loader.await()
  const failed = [...ctx.loader.entries()].filter(row => row.fiber?.state === FiberState.FAILED)
  assert.equal(failed.length, 0, `核心装配失败：${failed.map(row => row.options.id).join(',')}`)

  const services = createMydshPluginServices(ctx, {
    home,
    nodeExecutable: process.env.MYDSH_NODE_EXECUTABLE,
    toolchainDirectory: payload,
  })
  await services.initialize()
  await installPluginTools(ctx, services).await()
  return { ctx, hooks, services, createUserMessage }
}

function installConversionGuards({ ctx, home, seed, getAgent, send }) {
  const tracker = { requests: 0, tokens: 0, completedTools: [] }
  ctx.on('llm/stream', async function* (_options, next) {
    // 用量在流结束后才返回；发请求前按当前会话计量值加余量预留，防止超预算。
    const reserved =
      Math.ceil(ctx.tokenMeter.measure(getAgent().session).totalTokens * 1.2) +
      CONVERSION_BUDGET.output
    if (
      tracker.requests >= CONVERSION_BUDGET.requests ||
      tracker.tokens + reserved > CONVERSION_BUDGET.tokens
    ) {
      throw new Error('已达到本次真实模型验收预算')
    }
    tracker.requests += 1
    send({
      type: 'progress',
      message: `真实 Agent 模型请求 ${tracker.requests}/${CONVERSION_BUDGET.requests}`,
    })
    let usage
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') usage = chunk.usage
        yield chunk
      }
    } finally {
      tracker.tokens += usage
        ? (usage.totalTokens ??
          usage.inputTokens +
            usage.outputTokens +
            (usage.cacheReadTokens ?? 0) +
            (usage.cacheWriteTokens ?? 0))
        : reserved
    }
  })

  ctx.tools.guard(exec => {
    if (!ALLOWED_TOOLS.includes(exec.name)) return '本次验收只允许转换和文件编辑工具。'
    if (
      exec.name === 'converter_prepare' &&
      (exec.arguments.kind !== 'local' || exec.arguments.path !== seed.source)
    ) {
      return '只能准备已授权的官方文件侧栏源码。'
    }
    if (!['read', 'write', 'edit'].includes(exec.name)) return undefined
    const target = resolve(exec.arguments.file_path)
    const scoped = relative(join(home, 'conversions'), target).split(sep)
    if (!/^[a-f0-9-]{36}$/.test(scoped[0]) || scoped[1] !== 'source' || scoped.length < 3) {
      return '只允许访问转换源码副本。'
    }
    const existing = lstatSync(target, { throwIfNoEntry: false })
    if (existing?.isSymbolicLink() || target.includes(`${sep}node_modules${sep}`)) {
      return '不能通过依赖链接访问其他目录。'
    }
    return undefined
  })

  ctx.on('approval/request', request =>
    request.toolName === 'converter_install' ? 'allowed-once' : 'rejected',
  )
  ctx.on('tools/post-execute', async (exec, result, next) => {
    tracker.completedTools.push({ name: exec.name, error: Boolean(result.isError) })
    send({
      type: 'progress',
      message: `工具 ${exec.name}：${result.isError ? '需要修复' : '完成'}`,
    })
    return next()
  })
  return tracker
}

async function executeConversionAgentTask({
  ctx,
  services,
  tracker,
  seed,
  home,
  createUserMessage,
  send,
  onAgentCreated,
}) {
  const agent = await ctx.agentLoop.create(
    SESSION_ID,
    {
      provider: seed.providerId,
      model: seed.model,
      maxTokens: CONVERSION_BUDGET.output,
      ...(seed.reasoningEffort ? { reasoningEffort: seed.reasoningEffort } : {}),
    },
    { cwd: join(home, 'project') },
  )
  onAgentCreated(agent)
  agent.ctx.tools.restrict({ allow: ALLOWED_TOOLS })
  if (seed.setupOnly) {
    send({ type: 'setup-ready' })
    return
  }
  agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: buildConversionPrompt(seed.source) }],
      source: { kind: 'user' },
    }),
  )
  await agent.whenIdle()

  for (const requiredTool of [
    'converter_prepare',
    'read',
    'write',
    'converter_validate',
    'converter_install',
  ]) {
    assert(
      tracker.completedTools.some(call => call.name === requiredTool && !call.error),
      `真实 Agent 未完成 ${requiredTool}`,
    )
  }
  const plugin = services.manager.list().find(item => item.id === PLUGIN_ID)
  assert(plugin?.enabled && plugin.frontend, 'Agent 没有安装目标前端插件')
  const events = agent.session.snapshotEvents()
  assert(
    events.some(
      event => event.type === 'approval/decided' && event.data.outcome === 'allowed-once',
    ),
    '插件安装没有经过正常审批记录',
  )
  send({ type: 'installed', plugin, requests: tracker.requests, tokens: tracker.tokens })
}

/**
 * 在 Electron `utilityProcess` 中运行插件转换验收工作进程，处理初始化、Remote 代理与 Agent 转换任务。
 * @param {string} payload 隔离运行时 `runtime.asar` 或目录路径。
 */
export async function runConversionWorker(payload) {
  const parent = process.parentPort
  const home = process.env.MYDSH_HOME
  const remoteRequests = new Map()
  let services
  let hooks
  let ctx
  let agent
  let stopping = false

  const send = message => parent.postMessage(message)
  const stop = async () => {
    if (stopping) return
    stopping = true
    for (const controller of remoteRequests.values()) controller.abort()
    await agent?.cancel()
    await services?.dispose()
    await ctx?.fiber.dispose()
    hooks?.deregister()
    process.exit(0)
  }

  const seed = await new Promise(resolveSeed => {
    parent.on('message', ({ data: message }) => {
      if (message.type === 'init') resolveSeed(message)
      if (message.type === 'stop') void stop()
      if (message.type === 'cancel-remote') remoteRequests.get(message.id)?.abort()
      if (message.type === 'remote') {
        void handleWorkerRemoteRequest({ ctx, message, remoteRequests, send })
      }
    })
    send({ type: 'boot' })
  })

  try {
    process.env.DSH_HOME = join(home, 'data')
    const booted = await bootConversionContext({ payload, home, seed })
    ctx = booted.ctx
    hooks = booted.hooks
    services = booted.services

    const tracker = installConversionGuards({
      ctx,
      home,
      seed,
      getAgent: () => agent,
      send,
    })

    await executeConversionAgentTask({
      ctx,
      services,
      tracker,
      seed,
      home,
      createUserMessage: booted.createUserMessage,
      send,
      onAgentCreated: created => {
        agent = created
      },
    })
  } catch (error) {
    send({ type: 'failed', error: error.message })
    await stop()
  }
}
