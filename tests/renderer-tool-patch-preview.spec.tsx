// @vitest-environment jsdom
/**
 * 工具补丁预览组件单元测试（运行在 Vitest jsdom 环境）：
 * 校验 `ToolPatchPreview` 对 `apply_patch` 完整参数的 16 行截断预览、非补丁/残缺输入忽略，
 * 以及 `describeToolPatch` 基于补丁文件头生成多文件摘要的行为。
 * 每次测试后由 Testing Library `cleanup` 回收渲染树。
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ToolPatchPreview,
  describeToolPatch,
} from '../src/renderer/src/features/conversation/ToolPatchPreview.tsx'

function buildPatchEnvelope(bodyLines: string[]) {
  return JSON.stringify({
    patch: ['*** Begin Patch', ...bodyLines, '*** End Patch'].join('\n'),
  })
}

afterEach(cleanup)

describe('工具补丁预览', () => {
  it('长补丁仅渲染前 16 行并提示查看下方完整记录', () => {
    const addedLines = Array.from({ length: 20 }, (_, idx) => `+第 ${String(idx + 1)} 行`)
    const argsText = buildPatchEnvelope(['*** Add File: notes.txt', ...addedLines])

    render(<ToolPatchPreview toolName="apply_patch" argumentsText={argsText} />)

    expect(screen.getByText('+第 15 行')).toBeTruthy()
    expect(screen.queryByText('+第 16 行')).toBeNull()
    expect(screen.getByText('仅预览前 16 行，完整记录见下方输入。')).toBeTruthy()
  })

  it('忽略非 apply_patch 工具与 JSON 截断残缺的补丁参数', () => {
    const view = render(<ToolPatchPreview toolName="read" argumentsText='{"patch":"内容"}' />)
    expect(screen.queryByRole('region', { name: '请求的文件补丁预览' })).toBeNull()

    view.rerender(<ToolPatchPreview toolName="apply_patch" argumentsText='{"patch":"残缺' />)
    expect(screen.queryByRole('region', { name: '请求的文件补丁预览' })).toBeNull()
  })

  it('仅从完整补丁的文件头提取文件摘要', () => {
    const argsText = buildPatchEnvelope([
      '*** Update File: a.ts',
      '@@',
      '-旧',
      '+新',
      '*** Add File: b.ts',
      '+内容',
    ])

    expect(describeToolPatch('apply_patch', argsText)).toBe('a.ts 等 2 个文件')
    expect(describeToolPatch('apply_patch', '{"patch":"截断')).toBeNull()
    expect(describeToolPatch('read', argsText)).toBeNull()
  })
})
