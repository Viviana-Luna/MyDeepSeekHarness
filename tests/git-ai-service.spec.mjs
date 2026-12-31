/**
 * AI 提交后台服务集成单元测试（运行在 Vitest Node 进程）：
 * 通过真实 `LocalSubprocessRuntime` 受管 Git 子进程验证整文件二次确认、hook 中途取消清理、
 * hook 错误脱敏、引用发布期间取消的索引协调、停止后拒绝、预算失败恢复与跨项目隔离；
 * 共享模板仓库与 Cordis 上下文在 `afterAll` 销毁，单个用例目录和服务在 `afterEach` 逆序释放。
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GitAiService } from '../packages/desktop-services/src/git-ai-service.ts'
import { createGitAiRunner } from '../src/runtime/workspace/git-ai-process.ts'
import { ProjectAccessRegistry } from '../src/runtime/workspace/project-service.ts'

let sharedTemplateRepo = ''
let subprocessContext
const perTestDisposers = []

beforeAll(async () => {
  sharedTemplateRepo = mkdtempSync(join(tmpdir(), 'mydsh-ai-template-'))
  const runGit = (...args) =>
    execFileSync('git', args, { cwd: sharedTemplateRepo, encoding: 'utf8' })
  runGit('init', '-qb', 'main')
  runGit('config', 'user.name', '测试')
  runGit('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(sharedTemplateRepo, 'a.txt'), '基线\n')
  runGit('add', '.')
  runGit('commit', '-qm', '初始提交')
  writeFileSync(join(sharedTemplateRepo, 'a.txt'), '暂存\n')
  runGit('add', '.')
  writeFileSync(join(sharedTemplateRepo, 'a.txt'), '未暂存\n')

  subprocessContext = new Context()
  await subprocessContext.plugin(LocalSubprocessRuntime).await()
})

afterAll(async () => {
  await subprocessContext?.fiber.dispose()
  if (sharedTemplateRepo !== '') {
    rmSync(sharedTemplateRepo, { recursive: true, force: true })
  }
})

afterEach(async () => {
  const disposers = perTestDisposers.splice(0).toReversed()
  await disposers.reduce((chain, dispose) => chain.then(() => dispose()), Promise.resolve())
})

function waitForFileAppearance(filePath, signal) {
  if (existsSync(filePath)) return Promise.resolve()
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      waitForFileAppearance(filePath, signal).then(resolve, reject)
    }, 20)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function createServiceFixture(decorateRunner = runner => runner) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'mydsh-ai-service-'))
  cpSync(sharedTemplateRepo, repoRoot, { recursive: true })
  perTestDisposers.push(() => rmSync(repoRoot, { recursive: true, force: true }))

  const runGit = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  const registry = new ProjectAccessRegistry()
  const [project] = await registry.replaceFromSessionList({ items: [{ cwd: repoRoot }] })

  const llm = {
    async *stream(options) {
      const input = JSON.parse(options.messages[0].content[0].text)
      yield {
        type: 'text-delta',
        index: 0,
        text: JSON.stringify({
          batches: [{ message: '更新文件', itemIds: input.changes.map(item => item.id) }],
          deferred: [],
        }),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const run = decorateRunner(createGitAiRunner(subprocessContext.subprocess))
  const service = new GitAiService({ registry, run, llm: () => llm })
  perTestDisposers.push(() => service.dispose())

  const requestAnalyze = () =>
    service.call(project.id, 'gitAiAnalyze', {
      id: 'test',
      confirmed: true,
      provider: 'fixture',
      model: 'fixture',
      scope: { staged: true, working: true, untracked: true },
    })

  return { repoRoot, runGit, service, requestAnalyze, project, run, llm }
}

describe('AI 提交后台服务集成', () => {
  it('要求整文件变更二次确认，执行完成后释放快照且无临时锁残留', async () => {
    const { repoRoot, runGit, service, requestAnalyze, project } = await createServiceFixture()
    const analyzed = await requestAnalyze()
    const baseExecutePayload = {
      id: analyzed.id,
      plan: analyzed.plan,
      confirmed: true,
      wholeFileIds: [],
    }

    await expect(service.call(project.id, 'gitAiExecute', baseExecutePayload)).rejects.toThrow(
      '整文件',
    )
    await expect(
      service.call(project.id, 'gitAiDiff', { id: 'other', itemId: analyzed.items[0].id }),
    ).rejects.toThrow('失效')

    const executed = await service.call(project.id, 'gitAiExecute', {
      ...baseExecutePayload,
      wholeFileIds: [analyzed.items[0].id],
    })
    expect(executed.error).toBeNull()
    expect(executed.completed).toHaveLength(1)
    expect(runGit('show', 'HEAD:a.txt')).toBe('未暂存\n')
    expect(runGit('status', '--porcelain')).toBe('')

    await service.call(project.id, 'gitAiRelease', { id: analyzed.id })
    await expect(service.call(project.id, 'gitAiValidate', { id: analyzed.id })).rejects.toThrow(
      '失效',
    )
    expect(
      readdirSync(join(repoRoot, '.git')).some(
        name => name.startsWith('mydsh-ai-') || name.endsWith('.lock'),
      ),
    ).toBe(false)
  })

  it.each(['释放方案', '取消调用'])(
    '%s 时终止运行中的 pre-commit hook 并清理全部锁',
    async mode => {
      const { repoRoot, runGit, service, requestAnalyze, project } = await createServiceFixture()
      const analyzed = await requestAnalyze()
      const headBefore = runGit('rev-parse', 'HEAD')
      const hookFile = join(repoRoot, '.git/hooks/pre-commit')

      writeFileSync(
        hookFile,
        [
          '#!/bin/sh',
          // Windows Git Bash 的 $$ 是 MSYS2 虚拟 PID，优先读取 winpid 再原子落盘以便精准校验进程存活。
          'PID=$$',
          'if [ -r "/proc/$$/winpid" ]; then',
          '  read WINPID < "/proc/$$/winpid"',
          '  if [ -n "$WINPID" ]; then PID=$WINPID; fi',
          'fi',
          'printf \'%s\\n\' "$PID" > "$GIT_WORK_TREE/.git/hook-pid.tmp"',
          'mv "$GIT_WORK_TREE/.git/hook-pid.tmp" "$GIT_WORK_TREE/.git/hook-pid"',
          'sleep 60',
          '',
        ].join('\n'),
      )
      chmodSync(hookFile, 0o755)

      const abortController = new AbortController()
      const executionTask = service.call(
        project.id,
        'gitAiExecute',
        {
          id: analyzed.id,
          plan: analyzed.plan,
          confirmed: true,
          wholeFileIds: [analyzed.items[0].id],
        },
        abortController.signal,
      )

      const pidFile = join(repoRoot, '.git/hook-pid')
      await waitForFileAppearance(pidFile, AbortSignal.timeout(10_000))
      const hookPid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(Number.isInteger(hookPid) && hookPid > 0).toBe(true)
      expect(() => process.kill(hookPid, 0)).not.toThrow()

      if (mode === '释放方案') {
        await service.call(project.id, 'gitAiRelease', { id: analyzed.id })
      } else {
        abortController.abort()
      }

      await expect(executionTask).resolves.toMatchObject({
        completed: [],
        error: expect.stringContaining('已取消'),
      })
      expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
      expect(() => process.kill(hookPid, 0)).toThrow()
      expect(existsSync(join(repoRoot, '.git/index.lock'))).toBe(false)
      expect(existsSync(join(repoRoot, '.git/HEAD.lock'))).toBe(false)
    },
  )

  it('pre-commit hook 失败时脱敏输出阶段提示、保留索引并允许移除 hook 后直接重试', async () => {
    const { repoRoot, runGit, service, requestAnalyze, project } = await createServiceFixture()
    const analyzed = await requestAnalyze()
    const headBefore = runGit('rev-parse', 'HEAD')
    const indexBefore = readFileSync(join(repoRoot, '.git/index'))
    const hookFile = join(repoRoot, '.git/hooks/pre-commit')

    writeFileSync(hookFile, '#!/bin/sh\necho "Bearer fixture-sensitive-value" >&2\nexit 1\n')
    chmodSync(hookFile, 0o755)

    const executePayload = {
      id: analyzed.id,
      plan: analyzed.plan,
      confirmed: true,
      wholeFileIds: [analyzed.items[0].id],
    }

    await expect(service.call(project.id, 'gitAiExecute', executePayload)).resolves.toEqual({
      completed: [],
      error: 'Git 提交命令失败，请检查 Git hook、签名或仓库配置后重试',
      stale: false,
    })
    expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
    expect(readFileSync(join(repoRoot, '.git/index'))).toEqual(indexBefore)
    expect(existsSync(join(repoRoot, '.git/index.lock'))).toBe(false)

    rmSync(hookFile)
    const retried = await service.call(project.id, 'gitAiExecute', executePayload)
    expect(retried.error).toBeNull()
    expect(retried.completed).toHaveLength(1)
  })

  it('update-ref 完成瞬间收到取消信号时收尾本批索引协调并中止后续批次', async () => {
    const abortController = new AbortController()
    const { repoRoot, runGit, service, requestAnalyze, project } = await createServiceFixture(
      baseRunner => async command => {
        const output = await baseRunner(command)
        if (command.args[0] === 'update-ref') {
          abortController.abort()
        }
        return output
      },
    )

    writeFileSync(join(repoRoot, 'b.txt'), '留给下一批\n')
    const analyzed = await requestAnalyze()
    const firstItem = analyzed.items.find(item => item.relativePath === 'a.txt')
    const secondItem = analyzed.items.find(item => item.relativePath === 'b.txt')

    const outcome = await service.call(
      project.id,
      'gitAiExecute',
      {
        id: analyzed.id,
        plan: {
          batches: [
            { message: '第一批', itemIds: [firstItem.id] },
            { message: '第二批', itemIds: [secondItem.id] },
          ],
          deferred: [],
        },
        confirmed: true,
        wholeFileIds: [firstItem.id],
      },
      abortController.signal,
    )

    expect(outcome.completed).toEqual([
      {
        message: '第一批',
        itemIds: [firstItem.id],
        commitHash: runGit('rev-parse', 'HEAD').trim(),
      },
    ])
    expect(outcome.error).toContain('已取消')
    expect(runGit('status', '--porcelain')).toBe('?? b.txt\n')
    expect(existsSync(join(repoRoot, '.git/index.lock'))).toBe(false)
  })

  it('传入已中止的超时信号时在启动 Git 前立即失败', async () => {
    const { repoRoot, run } = await createServiceFixture()

    await expect(
      run({ cwd: repoRoot, args: ['status'], signal: AbortSignal.abort(new Error('采样超时')) }),
    ).rejects.toThrow('采样超时')
  })

  it('服务停止后立即拒绝新的分析请求', async () => {
    const { service, requestAnalyze } = await createServiceFixture()
    await service.dispose()

    await expect(requestAnalyze()).rejects.toThrow('服务已停止')
  })

  it('差异超预算时不调用模型且自动清理失败占位，删减大文件后可重新分析', async () => {
    const { repoRoot, service, requestAnalyze, project, llm } = await createServiceFixture()
    const streamSpy = vi.spyOn(llm, 'stream')
    writeFileSync(join(repoRoot, 'large.txt'), 'a'.repeat(280 * 1024))

    await expect(requestAnalyze()).rejects.toThrow('超过大小上限 256 KiB')
    expect(streamSpy).not.toHaveBeenCalled()
    await expect(service.call(project.id, 'gitAiValidate', { id: 'test' })).rejects.toThrow('失效')
    await expect(service.call(project.id, 'gitAiRelease', { id: 'test' })).resolves.toEqual({
      released: true,
    })

    rmSync(join(repoRoot, 'large.txt'))
    const recovered = await requestAnalyze()
    expect(recovered.items).toHaveLength(1)
    expect(streamSpy).toHaveBeenCalledOnce()
  })

  it('模型抛出含敏感正文与 cause 的异常时脱敏为固定模型阶段错误', async () => {
    const { requestAnalyze, llm } = await createServiceFixture()
    vi.spyOn(llm, 'stream').mockImplementation(() => {
      throw new Error('Bearer fixture-sensitive-value 代码正文', {
        cause: new Error('私有凭据'),
      })
    })

    const caughtError = await requestAnalyze().catch(error => error)
    expect(caughtError.message).toBe('模型请求失败，请检查所选提供方的连接与授权后重试')
    expect(caughtError.cause).toBeUndefined()
  })

  it('仓库处于合并等已知冲突态时透传仓库状态提示且不调用模型', async () => {
    const { repoRoot, runGit, requestAnalyze, llm } = await createServiceFixture()
    const streamSpy = vi.spyOn(llm, 'stream')
    writeFileSync(join(repoRoot, '.git/MERGE_HEAD'), runGit('rev-parse', 'HEAD'))

    await expect(requestAnalyze()).rejects.toThrow('仓库正在合并、变基或拣选')
    expect(streamSpy).not.toHaveBeenCalled()
  })

  it('方案与已授权项目绑定，跨项目校验请求被工作区边界拒绝', async () => {
    const { requestAnalyze, service } = await createServiceFixture()
    const analyzed = await requestAnalyze()

    await expect(
      service.call('other-project', 'gitAiValidate', { id: analyzed.id }),
    ).rejects.toThrow('项目不在当前 MyDSH 工作区范围内')
  })
})
