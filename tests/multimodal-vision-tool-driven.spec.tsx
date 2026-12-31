/**
 * 工具驱动按需识图回归测试：验证纯文本主模型零阻塞图片句柄投影、压缩前缀一致性、
 * 磁盘 LRU 缓存跨重启复用、批量识图有界并发与工具卡片中文标签/摘要格式化。
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MultimodalHelperService } from '../packages/llm/multimodal-helper/src/index.ts'
import { buildNativeToolViewModel } from '../src/renderer/src/features/conversation/tool-card/tool-view-model.ts'

function createVisionService(options: {
  readonly cacheFilePath: string
  readonly streamHandler: (req: unknown) => AsyncIterable<unknown>
}) {
  const ctx = new Context()
  const mount = (key: string, value: unknown) => {
    ctx.provide(key)
    ctx.set(key, value)
  }
  mount('llm', {
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      inputModalities: provider === 'google' ? ['text', 'image'] : ['text'],
    }),
    stream: options.streamHandler,
  })
  mount('tools', {})
  return new MultimodalHelperService(
    ctx,
    {
      vision: {
        get: () => ({ enabled: true, provider: 'google', model: 'gemini-3-flash' }),
      } as never,
      imageGeneration: {
        get: () => ({ enabled: false, provider: '', model: '', protocol: 'gemini-native' }),
      } as never,
    },
    { visionCachePath: options.cacheFilePath },
  )
}

describe('工具驱动按需识图与持久化缓存', () => {
  it('同步句柄投影零阻塞、磁盘 LRU 缓存跨重启复用、批量识图有界并发且渲染标签清晰', async () => {
    const cacheDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mydsh-vision-cache-')))
    const cacheFilePath = join(cacheDir, 'vision-cache.json')
    try {
      let inFlight = 0
      let peakInFlight = 0
      const visionCalls = vi.fn()
      const streamHandler = (req: unknown) => {
        visionCalls(req)
        return (async function* () {
          inFlight += 1
          peakInFlight = Math.max(peakInFlight, inFlight)
          await new Promise(resolve => setTimeout(resolve, 25))
          inFlight -= 1
          yield { type: 'text-delta' as const, index: 0, text: '已解析磁盘缓存测试图像' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        })()
      }

      const firstService = createVisionService({ cacheFilePath, streamHandler })
      const refA = {
        attachmentId: `sha256:${'a'.repeat(64)}` as never,
        mediaType: 'image/png' as const,
        bytes: 256,
        width: 800,
        height: 600,
        name: 'ui-bug.png',
      }
      const message = {
        id: 'msg-handle',
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: '帮我看看这张图' },
          { type: 'image' as const, attachment: refA },
        ],
        source: { kind: 'user' as const },
      }

      // 1. 同步句柄投影：零阻塞、不调用视觉模型，正常对话与压缩前缀完全一致。
      const projectedChat = firstService.formatImageHandlesForTextModel([message as never], {
        sessionId: 'sess-tool-driven',
      })
      const projectedCompact = firstService.formatImageHandlesForTextModel([message as never], {
        sessionId: 'sess-tool-driven',
        purpose: 'compaction',
      })
      expect(visionCalls).not.toHaveBeenCalled()
      expect(projectedChat[0]?.content[1]).toEqual(projectedCompact[0]?.content[1])
      const handleText = (projectedChat[0]?.content[1] as { text?: string } | undefined)?.text ?? ''
      expect(handleText).toContain('ui-bug.png')
      expect(handleText).toContain(String(refA.attachmentId))
      expect(handleText).toContain('inspect_image')
      expect(message.content[1]?.type).toBe('image')

      // 2. 批量识图使用有界并发（峰值不超过 3）并落盘持久化。
      const batchMessages = [1, 2, 3, 4, 5].map(idx => ({
        id: `msg-${String(idx)}`,
        role: 'user' as const,
        content: [
          {
            type: 'image' as const,
            attachment: {
              attachmentId: `sha256:${String(idx).repeat(64)}` as never,
              mediaType: 'image/png' as const,
              bytes: 128,
              width: 320,
              height: 240,
              name: `pic-${String(idx)}.png`,
            },
          },
        ],
        source: { kind: 'user' as const },
      }))
      await firstService.describeImagesForTextModel(batchMessages as never)
      expect(visionCalls).toHaveBeenCalledTimes(5)
      expect(peakInFlight).toBeGreaterThanOrEqual(2)
      expect(peakInFlight).toBeLessThanOrEqual(3)
      await firstService.flushVisionCache()

      // 3. 新服务实例从同一磁盘缓存路径启动，直接命中缓存零重复调用。
      const secondService = createVisionService({ cacheFilePath, streamHandler })
      visionCalls.mockClear()
      const cachedResult = await secondService.describeImagesForTextModel([
        batchMessages[0] as never,
      ])
      expect(visionCalls).not.toHaveBeenCalled()
      expect((cachedResult[0]?.content[0] as { text?: string } | undefined)?.text).toContain(
        '已解析磁盘缓存测试图像',
      )

      // 4. 渲染层工具视图模型为 inspect_image / generate_image 提供清晰中文标签与单行摘要。
      const inspectVm = buildNativeToolViewModel({
        type: 'tool',
        seq: 10,
        latestSeq: 11,
        time: 1000,
        endTime: 1200,
        turn: 1,
        callId: 'c-inspect',
        name: 'inspect_image',
        summary: '',
        argumentsText: JSON.stringify({
          images: [String(refA.attachmentId), `sha256:${'c'.repeat(64)}`],
          question: '请检查弹窗里的红色报错文案',
        }),
        resultText: '报错为 ECONNREFUSED',
        status: 'settled',
        isError: false,
      })
      expect(inspectVm.label).toBe('视觉识图')
      expect(inspectVm.summary).toBe('请检查弹窗里的红色报错文案（2 张图）')

      const generateVm = buildNativeToolViewModel({
        type: 'tool',
        seq: 12,
        latestSeq: 13,
        time: 1300,
        endTime: 1600,
        turn: 1,
        callId: 'c-gen',
        name: 'generate_image',
        summary: '',
        argumentsText: JSON.stringify({ prompt: '绘制液态玻璃图标' }),
        resultText: '已生成',
        status: 'settled',
        isError: false,
      })
      expect(generateVm.label).toBe('生成图片')
      expect(generateVm.summary).toBe('绘制液态玻璃图标')
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })
})
