/**
 * `@mydsh/acp` 普通文件附件端到端集成测试：
 * 验证经 `uploadFile` 与 `submitPrompt` 后，小体积 UTF-8 文本以 `resource` 内嵌、
 * 二进制 PDF 以标准 `resource_link` 与可读 `file://` URI 送达模拟 ACP 服务端进程。
 */
import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createAcpTestHarness,
  TEST_ACP_WINDOW_TOKEN as TOKEN,
} from './helpers/acp-client-fixture.mjs'

const tempDirs = []

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

describe('@mydsh/acp 文件附件端到端协议链路', () => {
  it('经 uploadFile 与 submitPrompt 将小文本内嵌 resource、PDF 以 resource_link 送达模拟 ACP 服务端', async () => {
    const { ctx, service, mockScript } = await createAcpTestHarness(tempDirs)
    const mdBytes = Buffer.from('# 补充说明\n加班记录核对\n', 'utf8')
    const pdfBytes = Buffer.from('%PDF-1.4\n%binary\x00\x01\x02\x03', 'binary')
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'File ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const created = await service.createSession(
        TOKEN,
        {
          profileId: custom.id,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )

      const mdReceipt = await service.uploadFile(TOKEN, {
        name: '补充说明.md',
        data: mdBytes.toString('base64'),
        mimeType: 'text/markdown',
      })
      const pdfReceipt = await service.uploadFile(TOKEN, {
        name: '劳动合同.pdf',
        data: pdfBytes.toString('base64'),
        mimeType: 'application/pdf',
      })

      const collected = []
      const abort = new AbortController()
      const turn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          collected.push(event)
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            !event.item.streaming
          ) {
            abort.abort()
          }
        }
      })()

      service.submitPrompt(TOKEN, {
        sessionId: created.id,
        text: '',
        files: [mdReceipt, pdfReceipt],
      })
      await turn

      const userEvent = collected.find(
        event => event.type === 'item-upsert' && event.item.kind === 'user',
      )
      expect(userEvent?.item.files).toEqual([mdReceipt, pdfReceipt])
      const replyEvent = collected.find(
        event => event.type === 'item-upsert' && event.item.kind === 'assistant',
      )
      expect(JSON.parse(replyEvent?.item.text ?? '{}')).toEqual({
        text: '',
        imageCount: 0,
        mimes: [],
        sizes: [],
        embeddedResources: [
          {
            mimeType: 'text/markdown',
            text: '# 补充说明\n加班记录核对\n',
            diskBytes: mdBytes.byteLength,
          },
        ],
        resourceLinks: [
          {
            name: '劳动合同.pdf',
            mimeType: 'application/pdf',
            size: pdfBytes.byteLength,
            diskBytes: pdfBytes.byteLength,
          },
        ],
      })
      const summary = (await service.status(TOKEN)).sessions.find(item => item.id === created.id)
      expect(summary?.title).toBe('发送了 2 个文件')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
