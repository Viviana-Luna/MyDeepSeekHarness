/**
 * 文件路径面包屑组件单元测试（运行在 Vitest jsdom 环境）：
 * 校验深层路径折叠展示末尾三级并保留完整无障碍名称与 title 提示，不持有外部资源。
 */
// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { FileBreadcrumb } from '../src/renderer/src/features/files/FileBreadcrumb.tsx'

afterEach(cleanup)

describe('FileBreadcrumb 路径折叠行为', () => {
  it('深层路径仅展示末尾三级片段，同时通过无障碍标签与 title 暴露完整路径', () => {
    const fullPath = 'src/renderer/src/features/files/FileViewer.tsx'
    render(<FileBreadcrumb path={fullPath} />)

    const nav = screen.getByRole('navigation', { name: `文件路径：${fullPath}` })
    expect(nav.getAttribute('title')).toBe(fullPath)
    expect(nav.textContent).toBe('…featuresfilesFileViewer.tsx')
    expect(within(nav).queryByText('renderer')).toBeNull()
  })
})
