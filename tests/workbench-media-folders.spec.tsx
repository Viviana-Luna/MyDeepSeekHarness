// @vitest-environment jsdom
/**
 * 对话媒体与附加文件夹单元测试：覆盖聊天内联图片与纯图消息保活、file:// 与项目外资产链接、
 * 灯箱另存为/定位/回填微调、文件夹拖入安全校验与有界目录树扫描，以及原生/ACP 文件夹投递契约。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpFileAttachmentStore } from '../packages/acp/client/src/file-attachments.ts'
import { dispatchNormalizedAcpUpdate } from '../packages/acp/client/src/client-session-ops.ts'
import { buildAcpFolderPromptBlocks } from '../packages/acp/client/src/media-extractor.ts'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import { normalizeSessionUpdate } from '../packages/acp/client/src/update-normalizer.ts'
import {
  assertSafeAttachedFolderPath,
  buildBoundedFolderAttachment,
} from '../src/main/attachments/chat-asset-security.ts'
import {
  extractAttachedFolderBlocks,
  formatAttachedFolderContextBlock,
} from '../src/shared/chat-assets.ts'
import { projectConversation } from '../src/shared/session-projection.ts'
import { buildAcpDisplayEntries } from '../src/renderer/src/features/acp/acp-turn-grouping.ts'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import {
  parseFileUri,
  resolveExternalAssetMention,
} from '../src/renderer/src/features/conversation/file-links.ts'
import { MessageMarkdown } from '../src/renderer/src/features/conversation/MessageMarkdown.tsx'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import { ImagePreviewLightbox } from '../src/renderer/src/shared/ui/ImagePreviewLightbox.tsx'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII='

afterEach(() => {
  cleanup()
  delete window.dshDesktop
})

describe('对话内联图片、纯图消息与文件链接', () => {
  it('ACP 纯图片助手回复不被忽略，内联 Base64 落盘转为轻量引用，工具产出图片在折叠后仍直出展示', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'mydsh-acp-media-'))
    try {
      const fileStore = new AcpFileAttachmentStore(dataRoot)
      const timeline = new AcpTimelineStore(() => undefined)
      timeline.append({ kind: 'user', id: 'u1', text: '把图修一下', createdAt: 1 })

      const editedImagePath = join(dataRoot, 'edited_image.png')
      const toolUpdate = normalizeSessionUpdate({
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-img',
          name: 'generate_image',
          title: '生成图片',
          status: 'completed',
          content: [
            {
              type: 'resource_link',
              uri: pathToFileURL(editedImagePath).toString(),
              name: 'edited_image.png',
              mimeType: 'image/png',
            },
          ],
        },
      })
      expect(toolUpdate.kind).toBe('tool')
      dispatchNormalizedAcpUpdate({
        update: toolUpdate,
        timeline,
        fileStore,
        currentUsage: null,
        applyMetadata: () => undefined,
        updateSummary: () => undefined,
      })

      const pureImageUpdate = normalizeSessionUpdate({
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: [{ type: 'image', data: PNG_BASE64, mimeType: 'image/png' }],
        },
      })
      expect(pureImageUpdate.kind).toBe('assistant-chunk')
      dispatchNormalizedAcpUpdate({
        update: pureImageUpdate,
        timeline,
        fileStore,
        currentUsage: null,
        applyMetadata: () => undefined,
        updateSummary: () => undefined,
      })
      timeline.finishStreaming()

      const snap = timeline.snapshot()
      const assistant = snap.find(item => item.kind === 'assistant')
      expect(assistant?.kind).toBe('assistant')
      if (assistant?.kind === 'assistant') {
        expect(assistant.text).toBe('')
        expect(assistant.images).toHaveLength(1)
        expect(assistant.images?.[0]?.attachmentId).toMatch(/^sha256:[a-f0-9]{64}$/u)
        // 快照中严禁残留原始 Base64 字段，防止触发 4 MiB 快照上限。
        expect(JSON.stringify(snap)).not.toContain(PNG_BASE64)
      }

      const entries = buildAcpDisplayEntries(snap, false)
      expect(entries.some(entry => entry.kind === 'turn-process')).toBe(true)
      const finalEntry = entries.at(-1)
      expect(finalEntry?.kind).toBe('item')
      if (finalEntry?.kind === 'item') {
        expect(finalEntry.deliverableImages).toHaveLength(1)
        expect(finalEntry.deliverableImages?.[0]?.sourcePath).toBe(editedImagePath)
        expect(finalEntry.turnFiles).toContain(editedImagePath)
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })

  it('原生投影保留纯图助手回复与 deliverables/presented 交付图片，并把用户附加文件夹折叠成芯片', async () => {
    const hostCall = vi.fn(async () => `data:image/png;base64,${PNG_BASE64}`)
    const readChatAssetImage = vi.fn(async () => ({
      name: 'poster.png',
      mediaType: 'image/png' as const,
      base64: PNG_BASE64,
      bytes: 68,
      localPath: '/project/out/poster.png',
    }))
    window.dshDesktop = {
      version: 24,
      host: { call: hostCall },
      attachments: {
        chooseImages: async () => [],
        importImages: async () => [],
        readChatAssetImage,
      },
    } as unknown as DesktopBridge

    const folderBlock = formatAttachedFolderContextBlock({
      id: 'folder:1',
      name: 'design-kit',
      path: '/Users/demo/design-kit',
      fileUri: 'file:///Users/demo/design-kit',
      entryCount: 12,
      truncated: false,
      treeSummary: 'tokens.json',
    })
    const events = [
      { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: 101,
        data: {
          turn: 1,
          source: { kind: 'user' },
          content: [{ type: 'text', text: `${folderBlock}\n\n请基于这个目录出海报` }],
        },
      },
      {
        type: 'deliverables/presented',
        seq: 3,
        time: 102,
        data: { turn: 1, callId: 'c1', files: [{ path: '/project/out/poster.png' }] },
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: 103,
        data: {
          turn: 1,
          step: 1,
          message: {
            content: [{ type: 'image', attachment: { attachmentId: 'att-1', name: 'pure.png' } }],
          },
        },
      },
      { type: 'turn/end', seq: 5, time: 104, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const projected = projectConversation(events)
    const assistant = projected.find(item => item.type === 'assistant')
    expect(assistant?.type).toBe('assistant')
    if (assistant?.type === 'assistant') {
      expect(assistant.text).toBe('')
      expect(assistant.images).toHaveLength(2)
    }

    const parsed = extractAttachedFolderBlocks(`${folderBlock}\n\n请基于这个目录出海报`)
    expect(parsed.folders).toHaveLength(1)
    expect(parsed.folders[0]?.name).toBe('design-kit')
    expect(parsed.cleanText).toBe('请基于这个目录出海报')

    render(<ConversationView sessionId="sess-1" history={events} projectCwd="/project" />)
    expect(screen.getByText('design-kit')).toBeTruthy()
    expect(screen.getByText('请基于这个目录出海报')).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'pure.png' })).toBeTruthy()
      expect(screen.getByRole('img', { name: 'poster.png' })).toBeTruthy()
    })
  })

  it('解析 macOS/Windows file:// URI、内联 Markdown 图片、项目外文件名芯片与灯箱三大动作', async () => {
    expect(parseFileUri('file:///Users/demo/out/%E5%9B%BE.png')).toEqual({
      path: '/Users/demo/out/图.png',
    })
    expect(parseFileUri('file:///C:/Users/demo/app.ts#L5-L9')).toEqual({
      path: 'C:/Users/demo/app.ts',
      line: 5,
    })
    expect(parseFileUri('file://evil-host/share/a.png')).toBeUndefined()
    expect(
      resolveExternalAssetMention(
        'edited_image.png',
        ['/Users/demo/.gemini/brain/edited_image.png'],
        '/project',
      ),
    ).toBe('/Users/demo/.gemini/brain/edited_image.png')

    const readChatAssetImage = vi.fn(async () => ({
      name: 'edited_image.png',
      mediaType: 'image/png' as const,
      base64: PNG_BASE64,
      bytes: 68,
      localPath: '/Users/demo/.gemini/brain/edited_image.png',
    }))
    const saveChatImageAs = vi.fn(async () => ({ status: 'saved' as const, fileName: 'saved.png' }))
    const revealChatAssetInFolder = vi.fn(async () => ({ revealed: true as const }))
    const onSendToComposer = vi.fn()
    window.dshDesktop = {
      version: 24,
      attachments: {
        chooseImages: async () => [],
        importImages: async () => [],
        readChatAssetImage,
        saveChatImageAs,
        revealChatAssetInFolder,
      },
    } as unknown as DesktopBridge

    render(
      <MessageMarkdown
        text={
          '![效果图](file:///Users/demo/.gemini/brain/edited_image.png)\n\n参见 `edited_image.png`'
        }
        projectCwd="/project"
        files={['/Users/demo/.gemini/brain/edited_image.png']}
        onSendImageToComposer={onSendToComposer}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'edited_image.png' })).toBeTruthy()
    })
    expect(screen.getByRole('button', { name: 'edited_image.png' })).toBeTruthy()

    const onClose = vi.fn()
    render(
      <ImagePreviewLightbox
        items={[
          {
            src: `data:image/png;base64,${PNG_BASE64}`,
            name: 'edited_image.png',
            mediaType: 'image/png',
            base64: PNG_BASE64,
            bytes: 68,
            localPath: '/Users/demo/.gemini/brain/edited_image.png',
          },
        ]}
        index={0}
        onClose={onClose}
        onSendToComposer={onSendToComposer}
      />,
    )

    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '另存为图片' }))
    await waitFor(() => expect(saveChatImageAs).toHaveBeenCalledOnce())
    fireEvent.click(within(dialog).getByRole('button', { name: /在.*中显示/u }))
    expect(revealChatAssetInFolder).toHaveBeenCalledWith({
      filePath: '/Users/demo/.gemini/brain/edited_image.png',
    })
    expect(within(dialog).getByText('引用')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '引用到输入框' }))
    expect(onSendToComposer).toHaveBeenCalledWith({
      name: 'edited_image.png',
      mediaType: 'image/png',
      base64: PNG_BASE64,
      bytes: 68,
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('ACP 消息列表在纯图助手回复与文件夹芯片场景下正常渲染，且支持将图片回填输入框', async () => {
    const onSendImageToComposer = vi.fn()
    const readChatAssetImage = vi.fn(async () => ({
      name: 'result.png',
      mediaType: 'image/png' as const,
      base64: PNG_BASE64,
      bytes: 68,
      localPath: '/tmp/result.png',
    }))
    window.dshDesktop = {
      version: 24,
      attachments: {
        chooseImages: async () => [],
        importImages: async () => [],
        readChatAssetImage,
      },
    } as unknown as DesktopBridge

    render(
      <AcpMessageList
        sessionKey="acp-1"
        projectCwd="/project"
        running={false}
        onSendImageToComposer={onSendImageToComposer}
        items={[
          {
            kind: 'user',
            id: 'u1',
            text: '',
            folders: [{ name: 'assets-dir', entryCount: 8, truncated: false }],
            createdAt: 1,
          },
          {
            kind: 'assistant',
            id: 'a1',
            text: '',
            streaming: false,
            images: [
              {
                name: 'result.png',
                mimeType: 'image/png',
                sourcePath: '/tmp/result.png',
              },
            ],
            createdAt: 2,
          },
        ]}
      />,
    )

    expect(screen.getByText('assets-dir')).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'result.png' })).toBeTruthy()
    })
  })
})

describe('文件夹拖入安全守卫、有界目录树摘要与 ACP 协议块', () => {
  it('拦截根目录、用户主目录根与敏感凭据目录，并生成跳过 .git/node_modules 的有界目录树', async () => {
    const fakeMydshHome = join(homedir(), '.mydsh')
    expect(() => assertSafeAttachedFolderPath('/', fakeMydshHome)).toThrow('磁盘根目录')
    expect(() => assertSafeAttachedFolderPath(homedir(), fakeMydshHome)).toThrow('用户主目录')
    expect(() => assertSafeAttachedFolderPath(join(homedir(), '.ssh'), fakeMydshHome)).toThrow(
      /凭据目录|私有数据目录|系统目录/u,
    )
    expect(() => assertSafeAttachedFolderPath(join(fakeMydshHome, 'data'), fakeMydshHome)).toThrow(
      '私有数据目录',
    )

    const root = mkdtempSync(join(tmpdir(), 'mydsh-folder-scan-'))
    try {
      mkdirSync(join(root, '.git'))
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
      writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), '')
      mkdirSync(join(root, 'src', 'ui'), { recursive: true })
      writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
      writeFileSync(join(root, 'src', 'ui', 'App.tsx'), 'export const App = () => null\n')
      writeFileSync(join(root, 'README.md'), '# demo\n')

      const attached = await buildBoundedFolderAttachment(root, fakeMydshHome)
      expect(attached.entryCount).toBe(5)
      expect(attached.truncated).toBe(false)
      expect(attached.treeSummary).toContain('src/')
      expect(attached.treeSummary).toContain('App.tsx')
      expect(attached.treeSummary).toContain('README.md')
      expect(attached.treeSummary).not.toContain('.git')
      expect(attached.treeSummary).not.toContain('node_modules')
      expect(attached.fileUri.startsWith('file://')).toBe(true)

      const blocks = buildAcpFolderPromptBlocks([attached])
      expect(blocks).toHaveLength(2)
      expect(blocks[0]?.type).toBe('text')
      expect(String(blocks[0]?.text)).toContain('<attached_folder ')
      expect(blocks[1]).toEqual({
        type: 'resource_link',
        uri: attached.fileUri,
        name: attached.name,
        mimeType: 'inode/directory',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
