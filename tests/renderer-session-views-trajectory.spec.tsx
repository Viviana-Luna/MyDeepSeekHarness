// @vitest-environment jsdom
/**
 * 轨迹视图与会话搜索单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖轨迹指标统计、顺序/真实时长轨道切换、记录检查器与日志导出、搜索过滤与空态隐藏控件，
 * 以及会话搜索合并本地元数据与 Host 正文命中并在卸载时取消在途搜索请求。
 * 每次用例结束后回收 DOM 与 `window.dshDesktop`。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionSearch } from '../src/renderer/src/features/search/SessionSearch.tsx'
import { TrajectoryView } from '../src/renderer/src/features/trajectory/TrajectoryView.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import { buildSessionDesktopBridge, buildSessionEvent } from './renderer-session-views-fixtures.ts'

afterEach(() => {
  cleanup()
  delete window.dshDesktop
})

describe('轨迹视图', () => {
  it('展示轮次与调用指标、轨道视图切换、检查器参数结果标签、日志导出与关键字搜索', async () => {
    const history = [
      buildSessionEvent('turn/start', 1, 1_000, { turn: 1 }),
      buildSessionEvent('user/message', 2, 1_100, {
        content: [{ type: 'text', text: '检查项目' }],
      }),
      buildSessionEvent('tool/call', 3, 1_200, {
        turn: 1,
        callId: 'call-1',
        name: 'search',
        arguments: 'src',
      }),
      buildSessionEvent('tool/result', 4, 1_500, {
        turn: 1,
        message: { source: { callId: 'call-1' }, content: [{ type: 'text', text: '找到文件' }] },
      }),
      buildSessionEvent('assistant/message', 5, 1_700, {
        turn: 1,
        message: { content: [{ type: 'text', text: '检查完成' }] },
      }),
      buildSessionEvent('turn/end', 6, 2_000, { turn: 1 }),
      buildSessionEvent('turn/start', 7, 3_000, { turn: 2 }),
      buildSessionEvent('user/message', 8, 3_100, {
        content: [{ type: 'text', text: '准备部署' }],
      }),
      buildSessionEvent('assistant/message', 9, 3_400, {
        turn: 2,
        message: { content: [{ type: 'text', text: '部署说明' }] },
      }),
      buildSessionEvent('turn/end', 10, 4_000, { turn: 2 }),
    ]

    const onExport = vi.fn(async () => ({ status: 'saved' as const, fileName: '会话日志.zip' }))
    render(<TrajectoryView history={history} canExport onExport={onExport} />)

    const metrics = screen.getByLabelText('轨迹指标')
    expect(within(metrics).getByText('轮次').nextElementSibling?.textContent).toBe('2')
    expect(within(metrics).getByText('调用').nextElementSibling?.textContent).toBe('1')

    const overview = screen.getByLabelText('轨迹概览')
    expect(within(overview).getByLabelText('输入，2 个事件')).toBeTruthy()
    expect(within(overview).getByLabelText('模型，2 个事件')).toBeTruthy()
    expect(within(overview).getByLabelText('工具，1 个事件')).toBeTruthy()
    expect(overview.querySelectorAll('[data-trajectory-kind="input"]')).toHaveLength(2)
    expect(overview.querySelectorAll('[data-trajectory-kind="model"]')).toHaveLength(2)
    expect(overview.querySelectorAll('[data-trajectory-kind="tool"]')).toHaveLength(1)
    expect((overview.querySelector('[data-sequence="3"]') as HTMLElement).style.left).toBe('20%')
    expect(within(overview).getByText('记录顺序')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '按真实时长显示' }))
    expect(within(overview).getByText('0 毫秒')).toBeTruthy()
    expect(within(overview).getByText('2.30 秒')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '第 1 轮' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '第 2 轮' })).toBeTruthy()
    expect(screen.getByText('search src → 找到文件')).toBeTruthy()

    fireEvent.click(screen.getByText('search src → 找到文件'))
    expect(screen.getByText('call-1')).toBeTruthy()
    expect(screen.getByLabelText('轨迹记录检查器')).toBeTruthy()
    expect(screen.getByRole('tab', { name: '参数' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '结果' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '导出日志' }))
    await waitFor(() => {
      expect(screen.getByText('已导出 会话日志.zip')).toBeTruthy()
    })
    expect(onExport).toHaveBeenCalledOnce()

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索轨迹' }), {
      target: { value: '部署' },
    })
    expect(screen.queryByRole('heading', { name: '第 1 轮' })).toBeNull()
    expect(screen.getByRole('heading', { name: '第 2 轮' })).toBeTruthy()
    expect(screen.getByText('准备部署')).toBeTruthy()
    expect(screen.getByText('部署说明')).toBeTruthy()
    expect(
      screen.getByLabelText('轨迹概览').querySelectorAll('[data-trajectory-kind]'),
    ).toHaveLength(5)
  })

  it('轨迹搜索无匹配项时显示明确的空匹配文案', () => {
    const history = [
      buildSessionEvent('turn/start', 1, 1_000, { turn: 1 }),
      buildSessionEvent('user/message', 2, 1_100, {
        content: [{ type: 'text', text: '查看状态' }],
      }),
      buildSessionEvent('turn/end', 3, 1_200, { turn: 1 }),
    ]
    render(<TrajectoryView history={history} />)

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索轨迹' }), {
      target: { value: '不存在' },
    })
    expect(screen.getByText('没有匹配的轨迹')).toBeTruthy()
  })

  it('空会话轨迹视图仅展示占位提示，隐藏搜索、导出与空时间轴控制条', () => {
    render(<TrajectoryView history={[]} canExport />)

    expect(screen.getByText('这个对话还没有轨迹')).toBeTruthy()
    expect(screen.queryByRole('searchbox', { name: '搜索轨迹' })).toBeNull()
    expect(screen.queryByRole('toolbar', { name: '轨迹控制' })).toBeNull()
    expect(screen.queryByRole('button', { name: '按真实时长显示' })).toBeNull()
    expect(screen.queryByRole('button', { name: '导出日志' })).toBeNull()
    expect(screen.queryByLabelText('轨迹概览')).toBeNull()
  })
})

describe('会话搜索弹窗', () => {
  it('合并本地标题匹配与 Host 全文片段命中，点选关闭并在卸载时取消搜索请求', async () => {
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'listSessions') {
        return {
          items: [
            {
              sessionId: '本地标题',
              title: '数据库迁移计划',
              updatedAt: 200,
              running: false,
              blank: false,
              cwd: '/work/甲',
            },
            {
              sessionId: '内容命中',
              title: '服务排错',
              updatedAt: 100,
              running: false,
              blank: false,
              cwd: '/work/乙',
            },
          ],
        }
      }
      if (operation === 'loadSessionPage') return { records: [], sessionId: payload.sessionId }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })

    const searchSessions = vi.fn(async () => ({
      items: [{ sessionId: '内容命中', snippet: '聊天里记录了数据库迁移的失败原因' }],
      hasMore: false,
    }))
    const cancelSessionSearch = vi.fn(async () => undefined)
    const bridge = buildSessionDesktopBridge(hostCall)
    bridge.host.searchSessions = searchSessions
    bridge.host.cancelSessionSearch = cancelSessionSearch
    window.dshDesktop = bridge

    const onClose = vi.fn()
    const view = render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <SessionSearch open onClose={onClose} />
      </Provider>,
    )

    await screen.findByRole('button', { name: /数据库迁移计划/u })
    fireEvent.change(screen.getByRole('searchbox', { name: '会话搜索词' }), {
      target: { value: '数据库迁移' },
    })

    await waitFor(() => {
      expect(searchSessions).toHaveBeenCalledWith('数据库迁移')
    })
    expect(await screen.findByText('聊天里记录了数据库迁移的失败原因')).toBeTruthy()
    expect(screen.getByRole('button', { name: /数据库迁移计划/u })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /服务排错/u }))
    expect(onClose).toHaveBeenCalledOnce()

    view.unmount()
    expect(cancelSessionSearch).toHaveBeenCalled()
  })
})
