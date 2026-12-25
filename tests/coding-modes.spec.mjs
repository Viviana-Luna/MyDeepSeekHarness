import { describe, it, expect, vi } from 'vitest'
import { apply, replaceTextEdits } from '../packages/preset/mydsh-presets/coding-tools.js'
import { AgentPresetRegistry } from '../packages/preset/agent-preset-registry/lib/index.js'
import { parsePatch, applyPatchText } from '../packages/preset/mydsh-presets/patch-format.js'

async function fixture(flavor, extra = {}, options = {}) {
  const definitions = new Map(),
    content = new Map([['code.txt', 'one\r\ntwo\r\nthree\r\n']])
  const writes = []
  const listeners = new Map()
  const globalTools = [...(options.globalTools ?? [])]
  const ctx = {
    inject: vi.fn(),
    on: vi.fn((event, handler) => {
      const set = listeners.get(event) ?? new Set()
      set.add(handler)
      listeners.set(event, set)
      return () => {
        set.delete(handler)
      }
    }),
    tools: {
      register: definition => {
        definitions.set(definition.name, definition)
      },
      getAll: vi.fn(() => globalTools),
      restrict: vi.fn(() => vi.fn()),
    },
    systemPrompt: { getSectionOrder: () => 0, section: vi.fn() },
    shell: {},
    shellEnv: {},
    jobs: {},
    sessionProjections: {
      register: vi.fn().mockResolvedValue({
        stateOf: () => [],
        readerFor: () => () => [],
        dispose: vi.fn(),
      }),
    },
    get: key => (key === 'jobs' ? ctx.jobs : undefined),
    emit: vi.fn(),
    waterfall: async (_event, _target, _exec, next) => next(),
    fs: {
      processPath: path => path,
      resolve: async path => ({ targetKey: path, displayPath: path }),
      stat: async target => ({
        type: 'file',
        size: Buffer.byteLength(content.get(target.targetKey)),
        version: 'v1',
      }),
      readText: async target => content.get(target.targetKey),
      writeText: async (target, after, _intent, signal) => {
        signal.throwIfAborted()
        const before = content.get(target.targetKey) ?? null
        writes.push(target.targetKey)
        content.set(target.targetKey, after)
        return { before, after, operation: before === null ? 'create' : 'update', version: 'v2' }
      },
    },
  }
  await apply(ctx, { flavor, ...extra })
  return {
    ctx,
    definitions,
    content,
    writes,
    globalTools,
    fire(event) {
      for (const handler of listeners.get(event) ?? []) handler()
    },
  }
}

describe('MyDSH 编码模式的工具契约', () => {
  it('极简模式只有四种基础工具，使用 pi 的路径与批量编辑字段，不屏蔽预设自己的工具', async () => {
    const { ctx, definitions } = await fixture('pi')
    expect([...definitions.keys()].toSorted()).toEqual(
      ['read', 'edit', 'write', process.platform === 'win32' ? 'powershell' : 'bash'].toSorted(),
    )
    expect(ctx.tools.restrict).not.toHaveBeenCalled()
    expect(definitions.get('read').parameters.required).toEqual(['path'])
    expect(definitions.get('edit').parameters.required).toEqual(['path', 'edits'])
    expect(definitions.get('write').parameters.required).toEqual(['path', 'content'])
    expect(
      definitions.get(process.platform === 'win32' ? 'powershell' : 'bash').parameters.properties
        .timeout.description,
    ).toContain('秒')
  })

  it('极简模式启用继承隔离时会动态拒绝全局业务工具，且不屏蔽自身核心工具', async () => {
    const { ctx, globalTools, fire } = await fixture(
      'pi',
      { isolateInheritedTools: true },
      {
        globalTools: [
          { name: 'read_session' },
          { name: 'github_list_prs' },
          { name: 'read' },
          ...(process.platform === 'win32' ? [{ name: 'glob' }] : []),
        ],
      },
    )
    expect(ctx.tools.restrict).toHaveBeenCalledTimes(1)
    expect(ctx.tools.restrict).toHaveBeenLastCalledWith({
      deny: ['github_list_prs', 'read_session'],
    })
    // 同一集合重复触发 tools/change 不得重入重建掩码；新增晚注册全局工具后应同步更新 deny 列表。
    fire('tools/change')
    expect(ctx.tools.restrict).toHaveBeenCalledTimes(1)
    globalTools.push({ name: 'acp_subagent' })
    fire('tools/change')
    expect(ctx.tools.restrict).toHaveBeenCalledTimes(2)
    expect(ctx.tools.restrict).toHaveBeenLastCalledWith({
      deny: ['acp_subagent', 'github_list_prs', 'read_session'],
    })
  })

  it('标准模式编码底座在四工具之上支持后台 Shell 与 update_plan，且不暴露 apply_patch', async () => {
    const { definitions } = await fixture('pi', { enableRunInBackground: true, includePlan: true })
    const shellTool = definitions.get(process.platform === 'win32' ? 'powershell' : 'bash')
    expect(shellTool.parameters.properties.run_in_background).toBeDefined()
    expect(definitions.has('update_plan')).toBe(true)
    expect(definitions.has('apply_patch')).toBe(false)
  })

  it('ChatGPT 模式提供命令、补丁与计划工具，不暴露 write/edit，计划复用 Session 待办日志', async () => {
    const { definitions } = await fixture('codex')
    for (const name of ['exec_command', 'apply_patch', 'update_plan'])
      expect(definitions.has(name)).toBe(true)
    expect(definitions.has('edit')).toBe(false)
    expect(definitions.has('write')).toBe(false)
    const append = vi.fn()
    const signal = new AbortController().signal
    await definitions
      .get('update_plan')
      .execute(
        { plan: [{ step: '完成验收', status: 'in_progress' }] },
        { agent: { session: { append } }, signal },
      )
    expect(append).toHaveBeenCalledWith('todo/write', {
      todos: [{ content: '完成验收', status: 'in_progress' }],
    })
  })

  it('补丁上下文不匹配时不写入前面的新文件，正确补丁保留 CRLF，取消拒绝写入', async () => {
    const { definitions, content, writes } = await fixture('codex')
    const patch = definitions.get('apply_patch')
    const signal = new AbortController().signal
    const exec = { signal }
    await expect(
      patch.execute(
        {
          patch:
            '*** Begin Patch\n*** Add File: new.txt\n+new\n*** Update File: code.txt\n@@\n-missing\n+fixed\n*** End Patch',
        },
        exec,
      ),
    ).rejects.toThrow('上下文')
    expect(writes).toEqual([])
    await patch.execute(
      {
        patch:
          '*** Begin Patch\n*** Update File: code.txt\n@@\n one\n-two\n+changed\n three\n*** End Patch',
      },
      exec,
    )
    expect(content.get('code.txt')).toBe('one\r\nchanged\r\nthree\r\n')
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      patch.execute(
        { patch: '*** Begin Patch\n*** Add File: cancelled.txt\n+new\n*** End Patch' },
        { signal: aborted.signal },
      ),
    ).rejects.toThrow()
    expect(content.has('cancelled.txt')).toBe(false)
  })

  it('批量替换相对于原文定位，拒绝歧义和重叠', () => {
    expect(
      replaceTextEdits('aaa bbb ccc', [
        { oldText: 'aaa', newText: 'bbb' },
        { oldText: 'bbb', newText: 'ddd' },
      ]),
    ).toBe('bbb ddd ccc')
    expect(() => replaceTextEdits('x x', [{ oldText: 'x', newText: 'y' }])).toThrow('一次')
    expect(() =>
      replaceTextEdits('abcd', [
        { oldText: 'abc', newText: 'x' },
        { oldText: 'bcd', newText: 'y' },
      ]),
    ).toThrow('重叠')
    expect(() => parsePatch('*** Begin Patch\n*** Delete File: code.txt\n*** End Patch')).toThrow(
      '删除',
    )
    expect(applyPatchText('a\nb', [{ before: ['b'], after: ['c'], context: '', end: true }])).toBe(
      'a\nc',
    )
  })

  it('已下线的 work 预设在恢复旧会话时平滑回退到 standard，并保留用户同名预设优先权', async () => {
    const standard = { id: 'standard', source: 'shipped', name: '标准模式' }
    const minimal = { id: 'minimal', source: 'shipped', name: '极简模式' }
    const fallbackResolved = await AgentPresetRegistry.prototype.resolve.call(
      {
        definitions: new Map([
          ['standard', { config: standard, ready: Promise.resolve() }],
          ['minimal', { config: minimal, ready: Promise.resolve() }],
        ]),
        requested: AgentPresetRegistry.prototype.requested,
        resolveRegisteredId: AgentPresetRegistry.prototype.resolveRegisteredId,
        diagnostic: async () => undefined,
        defaultId: 'standard',
      },
      'work',
    )
    expect(fallbackResolved.id).toBe('standard')

    const userWork = { id: 'work', source: 'user', name: '自定义工作' }
    const exactResolved = await AgentPresetRegistry.prototype.resolve.call(
      {
        definitions: new Map([
          ['standard', { config: standard, ready: Promise.resolve() }],
          ['work', { config: userWork, ready: Promise.resolve() }],
        ]),
        requested: AgentPresetRegistry.prototype.requested,
        resolveRegisteredId: AgentPresetRegistry.prototype.resolveRegisteredId,
        diagnostic: async () => undefined,
        defaultId: 'standard',
      },
      'work',
    )
    expect(exactResolved.id).toBe('work')
  })
})
