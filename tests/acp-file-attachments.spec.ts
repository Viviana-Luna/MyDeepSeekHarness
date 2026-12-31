/**
 * ACP 普通文件附件单元测试：覆盖文件名清洗、MIME 推断、内容寻址私有存储、
 * ACP `resource` / `resource_link` 协议块构造、`session/load` 回放隔离、队列与主进程参数边界校验。
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AcpFileAttachmentStore,
  buildAcpFilePromptBlocks,
  resolveAcpFileMimeType,
  sanitizeAcpFileLeafName,
} from '../packages/acp/client/src/file-attachments.ts'
import { AcpPromptQueue } from '../packages/acp/client/src/prompt-queue.ts'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import {
  normalizeSessionUpdate,
  parseInitializeResult,
} from '../packages/acp/client/src/update-normalizer.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'

const tempDirs: string[] = []

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

describe('ACP 普通文件附件存储与协议块构造', () => {
  it('清洗危险文件名、路径分隔符与 Windows 保留设备名，并准确推断 MIME 类型', () => {
    expect(sanitizeAcpFileLeafName('../../etc/passwd')).toBe('passwd')
    expect(sanitizeAcpFileLeafName('C:\\Users\\demo\\劳动合同?.pdf')).toBe('劳动合同_.pdf')
    expect(sanitizeAcpFileLeafName('CON.txt')).toBe('_CON.txt')
    expect(sanitizeAcpFileLeafName('..')).toBe('file')
    expect(sanitizeAcpFileLeafName('')).toBe('file')

    expect(resolveAcpFileMimeType('仲裁申请书.pdf', 'application/octet-stream')).toBe(
      'application/pdf',
    )
    expect(resolveAcpFileMimeType('证据清单.xlsx', null)).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(resolveAcpFileMimeType('说明.md', '')).toBe('text/markdown')
    expect(resolveAcpFileMimeType('录音.m4a', 'audio/mp4')).toBe('audio/mp4')
    expect(resolveAcpFileMimeType('unknown.bin', 'bad mime')).toBe('application/octet-stream')
  })

  it('按内容寻址落盘受限文件，按引擎 embeddedContext 能力选择 resource 或 resource_link', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mydsh-acp-files-'))
    tempDirs.push(root)
    const store = new AcpFileAttachmentStore(root)

    const markdownBytes = Buffer.from('# 仲裁证据目录\n\n1. 劳动合同\n', 'utf8')
    const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf\x00\x01\x02', 'binary')
    const fakeTextBytes = Buffer.from('binary\x00payload', 'binary')

    const mdReceipt = await store.saveEncoded({
      name: '../dir/证据目录.md',
      data: markdownBytes.toString('base64'),
      mimeType: 'application/octet-stream',
    })
    const pdfReceipt = await store.saveEncoded({
      name: '劳动合同.pdf',
      data: pdfBytes.toString('base64'),
      mimeType: 'application/pdf',
    })
    const fakeTextReceipt = await store.saveEncoded({
      name: 'corrupt.txt',
      data: fakeTextBytes.toString('base64'),
      mimeType: 'text/plain',
    })

    expect(mdReceipt.name).toBe('证据目录.md')
    expect(mdReceipt.mimeType).toBe('text/markdown')
    expect(mdReceipt.bytes).toBe(markdownBytes.byteLength)
    expect(mdReceipt.attachmentId).toMatch(/^sha256:[a-f0-9]{64}$/u)

    const storedMdPath = await store.resolveStoredFilePath(mdReceipt)
    expect(storedMdPath.startsWith(join(root, 'attachments'))).toBe(true)
    if (process.platform !== 'win32') {
      const info = await stat(storedMdPath)
      expect(info.mode & 0o777).toBe(0o600)
    }

    // 支持 embeddedContext 时：纯 UTF-8 小文本内嵌为 resource，PDF 与含 NUL 的伪文本走 resource_link。
    const embeddedBlocks = await buildAcpFilePromptBlocks({
      files: [mdReceipt, pdfReceipt, fakeTextReceipt],
      store,
      supportsEmbeddedContext: true,
    })
    expect(embeddedBlocks).toHaveLength(3)
    expect(embeddedBlocks[0]).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'text/markdown',
        text: '# 仲裁证据目录\n\n1. 劳动合同\n',
      },
    })
    expect(fileURLToPath(String((embeddedBlocks[0]!.resource as { uri: string }).uri))).toBe(
      storedMdPath,
    )
    expect(embeddedBlocks[1]).toMatchObject({
      type: 'resource_link',
      name: '劳动合同.pdf',
      mimeType: 'application/pdf',
      size: pdfBytes.byteLength,
    })
    expect(embeddedBlocks[2]).toMatchObject({
      type: 'resource_link',
      name: 'corrupt.txt',
      mimeType: 'text/plain',
      size: fakeTextBytes.byteLength,
    })

    // 不支持 embeddedContext 时：所有文件统一走 baseline resource_link。
    const linkOnlyBlocks = await buildAcpFilePromptBlocks({
      files: [mdReceipt],
      store,
      supportsEmbeddedContext: false,
    })
    expect(linkOnlyBlocks).toEqual([
      expect.objectContaining({
        type: 'resource_link',
        name: '证据目录.md',
        mimeType: 'text/markdown',
        size: markdownBytes.byteLength,
      }),
    ])

    // 伪造哈希或越界文件名会被严格拒绝。
    await expect(
      store.resolveStoredFilePath({
        ...pdfReceipt,
        name: '../evil.pdf',
      }),
    ).rejects.toThrow('无效')
    await expect(
      store.resolveStoredFilePath({
        ...pdfReceipt,
        bytes: pdfReceipt.bytes + 1,
      }),
    ).rejects.toThrow('完整性校验失败')
  })

  it('解析 initialize promptCapabilities 并在回放 user_message_chunk 时分离文件块而不倾倒内嵌正文', () => {
    const parsed = parseInitializeResult({
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      },
    })
    expect(parsed.promptCapabilities).toEqual({
      image: true,
      audio: true,
      embeddedContext: true,
    })

    const update = normalizeSessionUpdate({
      update: {
        sessionUpdate: 'user_message_chunk',
        content: [
          { type: 'text', text: '请核对这两份材料' },
          {
            type: 'resource',
            resource: {
              uri: 'file:///tmp/notes.md',
              mimeType: 'text/markdown',
              text: '不应倾倒进气泡的大段文件内容',
            },
          },
          {
            type: 'resource_link',
            uri: 'file:///tmp/%E5%90%88%E5%90%8C.pdf',
            name: '合同.pdf',
            mimeType: 'application/pdf',
            size: 2048,
          },
        ],
      },
    })
    expect(update.kind).toBe('user-chunk')
    if (update.kind !== 'user-chunk') return
    expect(update.text).toBe('请核对这两份材料')
    expect(update.files?.map(item => ({ name: item.name, mimeType: item.mimeType }))).toEqual([
      { name: 'notes.md', mimeType: 'text/markdown' },
      { name: '合同.pdf', mimeType: 'application/pdf' },
    ])

    const timeline = new AcpTimelineStore(() => undefined)
    timeline.appendUserChunk(update.text, update.images, update.files)
    const items = timeline.snapshot()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'user',
      text: '请核对这两份材料',
      files: [
        expect.objectContaining({ name: 'notes.md' }),
        expect.objectContaining({ name: '合同.pdf', bytes: 2048 }),
      ],
    })
  })

  it('主进程参数校验接受合法 uploadFile / submitPrompt，并拦截路径穿越、超限和非法字段', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const validFile = {
      attachmentId: `sha256:${'a'.repeat(64)}`,
      name: '劳动仲裁申请书.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: 4096,
    }

    expect(() =>
      checkAcpArguments('uploadFile', {
        request: {
          name: '劳动仲裁申请书.docx',
          data: Buffer.from('hello').toString('base64'),
          mimeType: validFile.mimeType,
        },
      }),
    ).not.toThrow()

    expect(() =>
      checkAcpArguments('submitPrompt', {
        request: {
          sessionId,
          text: '',
          files: [validFile],
        },
      }),
    ).not.toThrow()

    expect(() =>
      checkAcpArguments('uploadFile', {
        request: { name: 'bad.txt', data: 'not-valid-base64!!!' },
      }),
    ).toThrow('Base64')

    expect(() =>
      checkAcpArguments('submitPrompt', {
        request: {
          sessionId,
          text: 'test',
          files: [{ ...validFile, name: '../secret.txt' }],
        },
      }),
    ).toThrow('名称无效')

    expect(() =>
      checkAcpArguments('submitPrompt', {
        request: {
          sessionId,
          text: '   ',
          files: [],
        },
      }),
    ).toThrow('不能同时为空')

    expect(() =>
      checkAcpArguments('submitPrompt', {
        request: {
          sessionId,
          text: 'ok',
          files: Array.from({ length: 17 }, () => validFile),
        },
      }),
    ).toThrow('最多允许 16 个文件')
  })

  it('待发队列保留文件附件计数、禁止纯文本行内编辑并通过 readItem 按需取回文件列表', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const executedFiles: string[][] = []
    const queue = new AcpPromptQueue({
      isClosed: () => false,
      runSingleTurn: async (text, _images, _hasMore, files = []) => {
        executedFiles.push(files.map(item => item.name))
        if (text === '第一轮') await firstGate
      },
      cancelActiveTurn: vi.fn(),
      emit: () => undefined,
    })

    const file = {
      attachmentId: `sha256:${'b'.repeat(64)}`,
      name: '证据.pdf',
      mimeType: 'application/pdf',
      bytes: 1024,
    }
    const first = queue.submit('第一轮')
    const second = queue.submit('', [], false, [file])

    const snapshot = queue.snapshot()
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      text: '',
      imageCount: 0,
      fileCount: 1,
      editable: false,
    })
    expect(queue.update('edit', snapshot[0]!.id, '尝试覆盖')).toBe(false)
    expect(queue.readItem(snapshot[0]!.id)).toEqual({
      id: snapshot[0]!.id,
      text: '',
      images: [],
      files: [file],
    })

    releaseFirst()
    await Promise.all([first, second])
    expect(executedFiles).toEqual([[], ['证据.pdf']])
    queue.dispose()
  })
})
