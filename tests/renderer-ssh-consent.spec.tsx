// @vitest-environment jsdom
/**
 * SSH 命令与远程文件修改确认卡单元测试（运行在 Vitest jsdom 环境）：
 * 校验高危提权命令的单次授权与风险提示渲染，以及 SFTP Unified Diff 预览和会话级放行回传。
 * 每次用例结束后通过 `cleanup` 与 mock 重置回收测试状态。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PendingInteractionPanel } from '../src/renderer/src/features/composer/PendingInteractionPanel.tsx'
import type { DesktopPendingInteraction } from '../src/renderer/src/platform/contracts.ts'

const interactionStub = vi.hoisted(() => ({
  respond: vi.fn(),
  sessionId: 'session-ssh-consent',
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    selectedSessionId: interactionStub.sessionId,
    sessions: [{ sessionId: interactionStub.sessionId }],
  }),
  useWorkspaceStore: () => ({
    respondPendingInteraction: interactionStub.respond,
  }),
}))

interface SshPreviewEnvelope {
  readonly kind: 'command' | 'diff'
  readonly title: string
  readonly content: string
  readonly risks: string[]
}

function encodePreviewMarker(payload: SshPreviewEnvelope): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `MYDSH_SSH_PREVIEW_V1:${encoded}`
}

function buildSshConsentInteraction(config: {
  readonly key: string
  readonly header: string
  readonly question: string
  readonly metadataLines: readonly string[]
  readonly preview: SshPreviewEnvelope
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
}): DesktopPendingInteraction {
  return {
    kind: 'question',
    key: config.key,
    questions: [
      {
        id: 'mydsh-ssh-consent:host-1',
        header: config.header,
        question: config.question,
        detail: [...config.metadataLines, '', encodePreviewMarker(config.preview)].join('\n'),
        options: [...config.options],
      },
    ],
  }
}

afterEach(() => {
  cleanup()
  interactionStub.respond.mockReset()
})

describe('SSH 执行与文件修改确认卡', () => {
  it('展示高危 sudo 命令预览与风险提示，禁用会话免确认并支持单次批准', async () => {
    interactionStub.respond.mockResolvedValue({ accepted: true })
    const command = 'sudo systemctl restart nginx'
    const interaction = buildSshConsentInteraction({
      key: 'q-ssh-exec',
      header: 'SSH 权限提权',
      question: '允许在服务器「线上网关」执行以下 SSH 命令吗？',
      metadataLines: [
        '- 服务器：线上网关 (ops@10.0.0.8:22)',
        '- 工作目录：/srv/gateway',
        '- 权限提升：临时允许本次 sudo',
      ],
      preview: {
        kind: 'command',
        title: '待执行 SSH 命令',
        content: command,
        risks: ['影响运行中的服务或进程', '包含 sudo / 提权执行，将强制单次确认'],
      },
      options: [
        { label: '提权并允许本次操作', description: '仅授权本次执行一次。' },
        { label: '拒绝', description: '拒绝本次请求。' },
      ],
    })

    render(<PendingInteractionPanel interaction={interaction} />)
    expect(screen.getByLabelText('SSH 权限提权')).toBeTruthy()
    expect(screen.getByLabelText('待执行 SSH 命令').textContent).toBe(command)
    expect(screen.getByRole('note', { name: '风险提示' }).textContent).toContain('sudo')
    expect(screen.queryByRole('button', { name: /本次会话/u })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '提权并允许本次操作' }))
    await waitFor(() => {
      expect(interactionStub.respond).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: interactionStub.sessionId,
        key: 'q-ssh-exec',
        answers: [{ id: 'mydsh-ssh-consent:host-1', selected: ['提权并允许本次操作'] }],
      })
    })
  })

  it('展示 SFTP Unified Diff 变更预览并支持选择当前会话常规操作放行', async () => {
    interactionStub.respond.mockResolvedValue({ accepted: true })
    const unifiedDiff = [
      '--- a/srv/app/.env',
      '+++ b/srv/app/.env',
      '@@ -1,2 +1,2 @@',
      '-PORT=3000',
      '+PORT=8080',
      ' NODE_ENV=production',
    ].join('\n')
    const interaction = buildSshConsentInteraction({
      key: 'q-ssh-write',
      header: 'SSH 远程文件修改确认',
      question: '允许在服务器「测试主机」局部修改文件 /srv/app/.env 吗？',
      metadataLines: [
        '- 服务器：测试主机 (ops@10.0.0.9:22)',
        '- 目标文件：/srv/app/.env',
        '- 变更统计：+1 / -1 行',
      ],
      preview: {
        kind: 'diff',
        title: '远程文件变更预览：/srv/app/.env',
        content: unifiedDiff,
        risks: [],
      },
      options: [
        { label: '允许本次写入', description: '仅授权本次写入一次。' },
        { label: '本次会话允许该主机常规操作', description: '当前会话内免重复确认。' },
        { label: '拒绝', description: '拒绝本次请求。' },
      ],
    })

    render(<PendingInteractionPanel interaction={interaction} />)
    expect(screen.getByLabelText('SSH 远程文件修改确认')).toBeTruthy()
    const diffPreview = screen.getByLabelText('远程文件变更预览：/srv/app/.env')
    expect(diffPreview.textContent).toContain('+PORT=8080')
    expect(diffPreview.textContent).toContain('-PORT=3000')

    fireEvent.click(screen.getByRole('button', { name: '本次会话允许该主机常规操作' }))
    await waitFor(() => {
      expect(interactionStub.respond).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: interactionStub.sessionId,
        key: 'q-ssh-write',
        answers: [{ id: 'mydsh-ssh-consent:host-1', selected: ['本次会话允许该主机常规操作'] }],
      })
    })
  })
})
