/**
 * AI 提交模型分析管线单元测试（运行在 Vitest Node 进程）：
 * 使用隔离临时 Git 仓库与可控模型流桩，校验无工具调用、分析中工作区漂移拦截、
 * 授权与协议错误脱敏、ChatGPT 推理与密文预算隔离、流关闭清理与取消语义；
 * 全部临时仓库在 `afterEach` 中清理。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyzeGitChanges } from '../packages/desktop-services/src/git-ai-model.ts'
import { responseChunks } from '../packages/llm/llm-chatgpt/src/responses.ts'
import { ProjectAccessRegistry } from '../src/runtime/workspace/project-service.ts'
import { runGitAiTest } from './git-ai-fixture.ts'

const tempRepoRoots = []

afterEach(() => {
  for (const root of tempRepoRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function createModelAnalysisFixture() {
  const repoDir = mkdtempSync(join(tmpdir(), 'mydsh-git-ai-model-'))
  tempRepoRoots.push(repoDir)

  const runGit = (...args) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true })
  runGit('init', '-q', '-b', 'main')
  runGit('config', 'user.name', '测试用户')
  runGit('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repoDir, 'a.txt'), '初始\n')
  runGit('add', '.')
  runGit('commit', '-qm', '初始提交')
  writeFileSync(join(repoDir, 'a.txt'), '已修改\n')

  const registry = new ProjectAccessRegistry()
  const [project] = await registry.replaceFromSessionList({ items: [{ cwd: repoDir }] })
  if (!project) {
    throw new Error('测试项目未能成功注册')
  }

  return {
    repoDir,
    registry,
    request: {
      projectId: project.id,
      scope: { staged: true, working: true, untracked: true },
      provider: 'fixture',
      model: 'fixture-model',
    },
  }
}

function buildOptions(overrides = {}) {
  return {
    signal: new AbortController().signal,
    run: runGitAiTest,
    retain() {},
    ...overrides,
  }
}

function buildSingleBatchPlanText(requestOptions) {
  const content = requestOptions.messages[0]?.content[0]
  if (!content || content.type !== 'text') {
    throw new Error('缺少模型输入')
  }
  const input = JSON.parse(content.text)
  return JSON.stringify({
    batches: [{ message: '更新文件', itemIds: [input.changes[0]?.id] }],
    deferred: [],
  })
}

async function failWithPrivateGitError() {
  throw new Error('原始 Git 输出中含私有配置')
}

async function* emitTruncatedStream() {
  yield { type: 'text-delta', index: 0, text: '{}' }
}

async function* emitAuthErrorStream() {
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'AUTH',
        status: 401,
        message: '私有响应 Bearer fixture-token',
        requestId: '敏感标识',
      },
    },
  }
}

async function* emitCorruptPlanStream() {
  yield { type: 'text-delta', index: 0, text: '不能公开的无效输出' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function createChatGptSseBody({ answer, reasoning, onCancel }) {
  const outputItems = [
    { type: 'reasoning', id: 'reasoning-fixture', ...reasoning },
    {
      type: 'message',
      id: 'message-fixture',
      role: 'assistant',
      content: [{ type: 'output_text', text: answer }],
    },
  ]

  const sseEvents = outputItems.flatMap((item, outputIndex) => {
    const isMessage = item.type === 'message'
    const deltaType = isMessage
      ? 'response.output_text.delta'
      : 'response.reasoning_summary_text.delta'
    const deltaText = isMessage ? answer : (item.summary[0]?.text ?? '')
    return [
      { type: 'response.output_item.added', output_index: outputIndex, item },
      { type: deltaType, output_index: outputIndex, item_id: item.id, delta: deltaText },
      { type: 'response.output_item.done', output_index: outputIndex, item },
    ]
  })
  sseEvents.push({
    type: 'response.completed',
    response: { status: 'completed', output: outputItems },
  })

  const payloadBytes = new TextEncoder().encode(
    sseEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
  )
  let cursor = 0

  // 不主动关闭流，确保正常解析与预算中止路径都会显式取消底层 ReadableStream 读取。
  return new ReadableStream({
    pull(controller) {
      if (cursor >= payloadBytes.length) return
      const nextCursor = cursor + 4096
      controller.enqueue(payloadBytes.slice(cursor, nextCursor))
      cursor = nextCursor
    },
    cancel: onCancel,
  })
}

describe('AI 提交模型分析管线', () => {
  it('以空工具列表请求模型、校验方案、隐藏补丁正文并保持索引未变', async () => {
    const { repoDir, registry, request } = await createModelAnalysisFixture()
    const indexBefore = readFileSync(join(repoDir, '.git', 'index'))
    const stream = vi.fn(async function* (options) {
      yield { type: 'text-delta', index: 0, text: buildSingleBatchPlanText(options) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    const result = await analyzeGitChanges({ stream }, registry, request, buildOptions())

    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0]?.[0].tools).toEqual([])
    expect(result.plan.batches[0]?.message).toBe('更新文件')
    expect(result.items[0]?.relativePath).toBe('a.txt')
    expect(JSON.stringify(result)).not.toContain('已修改')
    expect(readFileSync(join(repoDir, '.git', 'index')).equals(indexBefore)).toBe(true)
  })

  it('模型流式生成期间工作区发生改动时丢弃返回方案', async () => {
    const { repoDir, registry, request } = await createModelAnalysisFixture()
    const stream = async function* (options) {
      const planJson = buildSingleBatchPlanText(options)
      writeFileSync(join(repoDir, 'a.txt'), '新内容\n')
      yield { type: 'text-delta', index: 0, text: planJson }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }

    await expect(analyzeGitChanges({ stream }, registry, request, buildOptions())).rejects.toThrow(
      '工作区',
    )
  })

  it('拒绝缺少 finish 事件的异常中断模型流', async () => {
    const { registry, request } = await createModelAnalysisFixture()

    await expect(
      analyzeGitChanges({ stream: emitTruncatedStream }, registry, request, buildOptions()),
    ).rejects.toThrow('缺少结束标记')
  })

  it('请求开始前已取消时直接中止且不触发模型调用', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const stream = vi.fn(emitTruncatedStream)
    const abortController = new AbortController()
    abortController.abort()

    await expect(
      analyzeGitChanges(
        { stream },
        registry,
        request,
        buildOptions({ signal: abortController.signal }),
      ),
    ).rejects.toThrow()
    expect(stream).not.toHaveBeenCalled()
  })

  it('采样阶段 Git 命令失败时不发送代码并屏蔽原始子进程异常', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const stream = vi.fn(emitTruncatedStream)

    await expect(
      analyzeGitChanges(
        { stream },
        registry,
        request,
        buildOptions({ run: failWithPrivateGitError }),
      ),
    ).rejects.toThrow('读取 Git 变更失败，请检查仓库状态和访问权限；本次未向模型发送内容')
    expect(stream).not.toHaveBeenCalled()
  })

  it('模型流返回授权失败时仅暴露固定分类提示，不泄露原始响应或请求标识', async () => {
    const { registry, request } = await createModelAnalysisFixture()

    await expect(
      analyzeGitChanges({ stream: emitAuthErrorStream }, registry, request, buildOptions()),
    ).rejects.toThrow('模型授权不可用，请在模型设置中检查登录或凭据后重试')
  })

  it('模型输出非法方案文本时仅提示校验失败，不回显原始文本', async () => {
    const { registry, request } = await createModelAnalysisFixture()

    await expect(
      analyzeGitChanges({ stream: emitCorruptPlanStream }, registry, request, buildOptions()),
    ).rejects.toThrow('模型返回的提交方案校验失败，请重新分析；未创建任何提交')
  })

  it.each([
    ['私有回放密文', { summary: [], encrypted_content: 'x'.repeat(128 * 1024) }],
    ['推理摘要', { summary: [{ type: 'summary_text', text: '推理'.repeat(32 * 1024) }] }],
  ])('ChatGPT 的%s不计入方案文本预算并在完成后主动释放流读取', async (_label, reasoning) => {
    const { repoDir, registry, request } = await createModelAnalysisFixture()
    const indexBefore = readFileSync(join(repoDir, '.git', 'index'))
    const onCancel = vi.fn()
    let sseBody

    const stream = options => {
      sseBody = createChatGptSseBody({
        answer: buildSingleBatchPlanText(options),
        reasoning,
        onCancel,
      })
      return responseChunks(sseBody, options.signal, () => {}, 'fixture-account', 'fixture-model')
    }

    const result = await analyzeGitChanges({ stream }, registry, request, buildOptions())

    expect(result.plan.batches[0].message).toBe('更新文件')
    expect(JSON.stringify(result)).not.toMatch(/encrypted_content|推理|fixture-account/)
    expect(readFileSync(join(repoDir, '.git', 'index')).equals(indexBefore)).toBe(true)
    expect(onCancel).toHaveBeenCalledOnce()
    expect(sseBody.locked).toBe(false)
  })

  it('逐字符细粒度分片的事件包装开销不挤占方案字节预算', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const stream = async function* (options) {
      const paddedAnswer = ' '.repeat(4096) + buildSingleBatchPlanText(options)
      for (const ch of paddedAnswer) {
        yield { type: 'text-delta', index: 0, text: ch }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: paddedAnswer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }

    const result = await analyzeGitChanges({ stream }, registry, request, buildOptions())
    expect(result.plan.batches[0].message).toBe('更新文件')
  })

  it('block-end 权威文本覆盖前置增量而不重复累计预算', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const stream = async function* (options) {
      const answer = ' '.repeat(40 * 1024) + buildSingleBatchPlanText(options)
      yield { type: 'text-delta', index: 0, text: answer }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }

    const result = await analyzeGitChanges({ stream }, registry, request, buildOptions())
    expect(result.plan.batches[0].message).toBe('更新文件')
  })

  it('不访问也不序列化 finish 事件上挂载的私有 replayState 属性', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const readReplayState = vi.fn(() => {
      throw new Error('不应访问私有回放')
    })
    const stream = async function* (options) {
      yield { type: 'text-delta', index: 0, text: buildSingleBatchPlanText(options) }
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        get replayState() {
          return readReplayState()
        },
      }
    }

    const result = await analyzeGitChanges({ stream }, registry, request, buildOptions())
    expect(result.plan.batches[0].message).toBe('更新文件')
    expect(readReplayState).not.toHaveBeenCalled()
  })

  it('实际方案正文超出 64 KiB 上限时中止读取、释放锁且不留存快照', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const onCancel = vi.fn()
    const retain = vi.fn()
    let sseBody

    const stream = options => {
      sseBody = createChatGptSseBody({
        answer: ' '.repeat(64 * 1024 + 1),
        reasoning: { summary: [] },
        onCancel,
      })
      return responseChunks(sseBody, options.signal, () => {}, 'fixture-account', 'fixture-model')
    }

    await expect(
      analyzeGitChanges({ stream }, registry, request, buildOptions({ retain })),
    ).rejects.toThrow('超过大小上限')
    expect(onCancel).toHaveBeenCalledOnce()
    expect(sseBody.locked).toBe(false)
    expect(retain).not.toHaveBeenCalled()
  })

  it.each([
    [
      '完整块超限',
      [{ type: 'block-end', index: 0, block: { type: 'text', text: 'x'.repeat(65537) } }],
      '大小上限',
    ],
    ['非法工具', [{ type: 'block-start', index: 0, blockType: 'tool-call' }], '唯一文本方案'],
    [
      '多个文本块',
      [
        { type: 'text-delta', index: 0, text: '{}' },
        { type: 'text-delta', index: 1, text: '{}' },
      ],
      '唯一文本方案',
    ],
    ['截断结束', [{ type: 'finish', reason: { kind: 'max-tokens' } }], '未正常结束'],
    [
      '结束后迟到',
      [
        { type: 'finish', reason: { kind: 'stop' } },
        { type: 'text-delta', index: 0, text: '{}' },
      ],
      '结束后继续',
    ],
  ])(
    '异常流场景「%s」下及时关闭生成器且不保留方案',
    async (_label, emittedChunks, expectedError) => {
      const { registry, request } = await createModelAnalysisFixture()
      const onFinally = vi.fn()
      const retain = vi.fn()
      const stream = async function* () {
        try {
          yield* emittedChunks
        } finally {
          onFinally()
        }
      }

      await expect(
        analyzeGitChanges({ stream }, registry, request, buildOptions({ retain })),
      ).rejects.toThrow(expectedError)
      expect(onFinally).toHaveBeenCalledOnce()
      expect(retain).not.toHaveBeenCalled()
    },
  )

  it('接收推理分片期间触发中止时关闭迭代器并丢弃后续文本', async () => {
    const { registry, request } = await createModelAnalysisFixture()
    const abortController = new AbortController()
    const onFinally = vi.fn()
    const retain = vi.fn()

    const stream = async function* (options) {
      try {
        yield { type: 'reasoning-delta', index: 0, text: '推理'.repeat(65536) }
        abortController.abort()
        yield { type: 'text-delta', index: 1, text: buildSingleBatchPlanText(options) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        onFinally()
      }
    }

    await expect(
      analyzeGitChanges(
        { stream },
        registry,
        request,
        buildOptions({ signal: abortController.signal, retain }),
      ),
    ).rejects.toThrow()
    expect(onFinally).toHaveBeenCalledOnce()
    expect(retain).not.toHaveBeenCalled()
  })
})
