/**
 * ChatGPT 适配器图像附件序列化单元测试（运行在 Vitest Node 进程）：
 * 验证持久化图片附件在用户消息与工具返回中的 Responses 编码顺序、卸载图片占位文本，
 * 以及非视觉模型、损坏/缺失附件与已取消信号下的前置拦截。
 * 每个用例在 finally 中销毁适配器、Cordis 上下文与临时附件目录。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { LocalAttachmentStore } from '../packages/attachment/attachment-local/lib/index.js'
import { ChatGPTAdapter, PROVIDER } from '../packages/llm/llm-chatgpt/lib/index.js'
import {
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../packages/llm/llm/lib/index.js'

const sharp = createRequire(
  new URL('../packages/attachment/attachment-local/package.json', import.meta.url),
)('sharp')

const SAMPLE_PNG = await sharp({
  create: { width: 3, height: 2, channels: 3, background: { r: 24, g: 120, b: 200 } },
})
  .png()
  .toBuffer()

const VISION_MODEL = {
  id: 'fixture-vision',
  name: '隔离视觉模型',
  contextWindow: 128_000,
  reasoningEfforts: [],
  inputModalities: ['text', 'image'],
}

const staticCredential = async () => ({
  accountId: 'fixture-account',
  accessToken: 'fixture-token',
})

async function drainStream(stream) {
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  return chunks
}

function buildCompletedImageAck() {
  const replyItem = {
    type: 'message',
    id: 'msg_done',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: '收到图片', annotations: [] }],
  }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: replyItem },
    { type: 'response.output_item.done', output_index: 0, item: replyItem },
    { type: 'response.completed', response: { status: 'completed', output: [replyItem] } },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('ChatGPT Responses 图片附件编解码与守卫', () => {
  it('按消息与工具内容原序内联持久图片，已卸载图片仅输出占位且不篡改原消息对象', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-chatgpt-image-'))
    const ctx = new Context()
    let adapter

    try {
      await ctx.plugin(LocalAttachmentStore, { dshHome: tempDir }).await()
      const savedAttachment = await ctx.attachments.saveImage({
        data: SAMPLE_PNG,
        mediaType: 'image/png',
        name: 'fixture.png',
      })
      const verifiedImage = await ctx.attachments.readImage(savedAttachment)
      const payloads = []

      adapter = new ChatGPTAdapter({
        models: () => [VISION_MODEL],
        credential: staticCredential,
        attachments: () => ctx.attachments,
        fetch: async (_url, init) => {
          payloads.push(JSON.parse(zstdDecompressSync(init.body).toString()))
          return buildCompletedImageAck()
        },
      })

      const conversation = [
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '前文' },
            { type: 'image', attachment: savedAttachment },
            { type: 'text', text: '后文' },
          ],
        }),
        createAssistantMessage({
          source: { provider: PROVIDER, model: VISION_MODEL.id },
          content: [
            {
              type: 'tool-call',
              id: ToolCallId('call_image'),
              name: 'view_image',
              arguments: '{}',
            },
          ],
        }),
        createToolResultMessage({
          callId: ToolCallId('call_image'),
          isError: false,
          content: [
            { type: 'text', text: '工具结果' },
            { type: 'image', attachment: savedAttachment },
            { type: 'image', attachment: savedAttachment, offloaded: true },
          ],
        }),
      ]

      const snapshotBefore = JSON.stringify(conversation)
      await drainStream(
        adapter.stream({ provider: PROVIDER, model: VISION_MODEL.id, messages: conversation }),
      )

      const encodedInput = payloads[0].input
      const expectedDataUrl = `data:image/png;base64,${Buffer.from(verifiedImage.data).toString('base64')}`

      expect(encodedInput[0].content).toMatchObject([
        { type: 'input_text', text: '前文' },
        { type: 'input_text' },
        { type: 'input_image', image_url: expectedDataUrl, detail: 'auto' },
        { type: 'input_text', text: '后文' },
      ])
      expect(encodedInput[2]).toMatchObject({
        type: 'function_call_output',
        call_id: 'call_image',
        output: [
          { type: 'input_text', text: '工具结果' },
          { type: 'input_text' },
          { type: 'input_image', image_url: expectedDataUrl },
          { type: 'input_text' },
        ],
      })
      expect(encodedInput[2].output[3].text).toContain('image omitted')
      expect(JSON.stringify(conversation)).toBe(snapshotBefore)
      expect(snapshotBefore).not.toContain('base64')
      expect((await adapter.resolveModel(PROVIDER, VISION_MODEL.id)).inputModalities).toEqual([
        'text',
        'image',
      ])
    } finally {
      adapter?.dispose()
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('拦截无视觉能力模型、元数据篡改、磁盘缺失与已取消信号，且不发起网络请求', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-chatgpt-image-'))
    const ctx = new Context()
    const fetchSpy = vi.fn(buildCompletedImageAck)
    let adapter

    try {
      await ctx.plugin(LocalAttachmentStore, { dshHome: tempDir }).await()
      const attachment = await ctx.attachments.saveImage({
        data: SAMPLE_PNG,
        mediaType: 'image/png',
      })
      const baseMessages = [
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment }],
        }),
      ]

      let exposedModel = { ...VISION_MODEL, inputModalities: ['text'] }
      adapter = new ChatGPTAdapter({
        models: () => [exposedModel],
        credential: staticCredential,
        attachments: () => ctx.attachments,
        fetch: fetchSpy,
      })

      await expect(
        drainStream(
          adapter.stream({ provider: PROVIDER, model: VISION_MODEL.id, messages: baseMessages }),
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })

      exposedModel = VISION_MODEL
      const tamperedMessages = [
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'image', attachment },
            { type: 'image', attachment: { ...attachment, width: attachment.width + 1 } },
          ],
        }),
      ]
      await expect(
        drainStream(
          adapter.stream({
            provider: PROVIDER,
            model: VISION_MODEL.id,
            messages: tamperedMessages,
          }),
        ),
      ).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })

      await rm(ctx.attachments.imageHostPath(attachment))
      await expect(
        drainStream(
          adapter.stream({ provider: PROVIDER, model: VISION_MODEL.id, messages: baseMessages }),
        ),
      ).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })

      const abortController = new AbortController()
      abortController.abort()
      await expect(
        drainStream(
          adapter.stream({
            provider: PROVIDER,
            model: VISION_MODEL.id,
            messages: baseMessages,
            signal: abortController.signal,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ABORTED' })

      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      adapter?.dispose()
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
