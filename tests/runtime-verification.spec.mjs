/**
 * 真实运行时验收执行器单元测试（运行在 Vitest Node 进程）：
 * 校验 `runRuntimeVerification` 的隔离环境注入、系统钥匙串保留、总超时强杀、准备失败清理与中止信号处理；
 * 每次执行都会创建临时目录和短暂 Node 子进程，并在测试中断言已彻底清理无残留。
 */
import { existsSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { runRuntimeVerification } from '../scripts/runtime-verification.mjs'

function snapshotVerifyTempDirs() {
  return new Set(readdirSync(tmpdir()).filter(name => name.startsWith('mydsh-verify-')))
}

function findLeakedVerifyDirs(beforeSnapshot) {
  return [...snapshotVerifyTempDirs()].filter(name => !beforeSnapshot.has(name))
}

function runNodeVerification(options) {
  return runRuntimeVerification({
    command: process.execPath,
    cwd: process.cwd(),
    ...options,
  })
}

describe('真实运行时验收执行器', () => {
  it('启用系统钥匙串选项时保留宿主 HOME，同时隔离 MYDSH_HOME 并在结束后清理目录', async () => {
    const result = await runNodeVerification({
      args: [
        '-e',
        'console.log(JSON.stringify({userHome:process.env.HOME,mydshHome:process.env.MYDSH_HOME}))',
      ],
      label: '系统钥匙串环境',
      useSystemKeychain: true,
      timeoutMs: 2_000,
    })

    expect(JSON.parse(result.stdout)).toEqual({
      userHome: homedir(),
      mydshHome: result.mydshHome,
    })
    expect(existsSync(result.verifyHome)).toBe(false)
  })

  it('向子进程注入隔离验收根目录并在正常退出后自动移除', async () => {
    const result = await runNodeVerification({
      args: ['-e', "console.log(process.env.MYDSH_VERIFY_HOME ?? '')"],
      label: 'runner 成功场景',
      timeoutMs: 2_000,
    })

    expect(result.stdout).toContain(result.verifyHome)
    expect(existsSync(result.verifyHome)).toBe(false)
  })

  it('子进程超过总时限时强制终止并回收全部临时目录', async () => {
    const before = snapshotVerifyTempDirs()

    await expect(
      runNodeVerification({
        args: ['-e', 'setInterval(() => undefined, 1000)'],
        label: 'runner 超时场景',
        timeoutMs: 50,
      }),
    ).rejects.toThrow('超过 50ms 总时限')

    expect(findLeakedVerifyDirs(before)).toEqual([])
  })

  it('准备隔离项目失败时恢复现场并删除新建的临时目录', async () => {
    const before = snapshotVerifyTempDirs()
    const savedPath = process.env.PATH
    process.env.PATH = ''
    try {
      await expect(
        runNodeVerification({
          args: ['-e', 'process.exit(0)'],
          label: 'runner 项目准备失败场景',
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow()
    } finally {
      process.env.PATH = savedPath
    }

    expect(findLeakedVerifyDirs(before)).toEqual([])
  })

  it('传入已中止的 AbortSignal 时立即拒绝且不创建任何临时目录', async () => {
    const before = snapshotVerifyTempDirs()

    await expect(
      runNodeVerification({
        args: ['-e', 'process.exit(0)'],
        label: '提前取消',
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow('已取消')

    expect(findLeakedVerifyDirs(before)).toEqual([])
  })

  it('执行中途触发中止信号时结束子进程并清理隔离目录', async () => {
    const before = snapshotVerifyTempDirs()
    const abortController = new AbortController()
    const abortTimer = setTimeout(() => abortController.abort(), 100)

    try {
      await expect(
        runNodeVerification({
          args: ['-e', 'setInterval(() => undefined, 1000)'],
          label: '运行中取消',
          timeoutMs: 5_000,
          signal: abortController.signal,
        }),
      ).rejects.toThrow('已取消')
    } finally {
      clearTimeout(abortTimer)
    }

    expect(findLeakedVerifyDirs(before)).toEqual([])
  })
})
