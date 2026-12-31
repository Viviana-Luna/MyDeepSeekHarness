// @vitest-environment jsdom
/**
 * 设置中心已归档会话与未归属历史会话单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖归档搜索过滤、恢复失败重试、单条与批量永久删除确认及部分失败续删，
 * 以及未归属历史会话的独立展示、恢复原目录与一键归档流程。
 * 每次用例结束后通过 `teardownSettingsDomEnvironment` 清理环境状态。
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import {
  READY_HOST_STATUS,
  buildSettingsDesktopBridge,
  createStandardSettingsHostCall,
  mountAndOpenSettingsDialog,
  setupSettingsDomEnvironment,
  teardownSettingsDomEnvironment,
} from './renderer-settings-dialog-fixtures.tsx'

beforeEach(setupSettingsDomEnvironment)
afterEach(teardownSettingsDomEnvironment)

describe('设置中心已归档会话页', () => {
  it('支持按项目搜索、恢复重试、单条与批量永久删除确认以及部分失败重试', async () => {
    const baseCall = createStandardSettingsHostCall(true)
    let archivedIds = ['旧会话', '归档会话']
    let shouldFailRestore = true
    let shouldFailDelete = true
    let failingBatchId: string | null = null

    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'listSessions') {
        return {
          items: [
            { sessionId: '旧会话', title: '较早的讨论', updatedAt: 100, blank: false },
            { sessionId: '归档会话', title: '待恢复的项目讨论', updatedAt: 200, blank: false },
          ],
        }
      }
      if (operation === 'listWorkspaces') {
        return {
          archivedSessionIds: archivedIds,
          items: [
            {
              workspaceId: '项目',
              path: '/work/project',
              title: '原项目',
              sessionIds: ['归档会话'],
              createdAt: '2026-09-24T00:00:00.000Z',
              updatedAt: '2026-09-24T00:00:00.000Z',
            },
          ],
        }
      }
      if (operation === 'loadSessionPage') return { records: [] }
      if (operation === 'unarchiveSession') {
        if (shouldFailRestore) throw new Error('恢复失败，请重试')
        archivedIds = archivedIds.filter(id => id !== payload.sessionId)
        return { archivedSessionIds: archivedIds }
      }
      if (operation === 'deleteArchivedSession') {
        if (shouldFailDelete || payload.sessionId === failingBatchId) {
          throw new Error(
            "Error invoking remote method 'dsh-desktop:host:call': Error: gateway/internal: 无法写入会话目录",
          )
        }
        archivedIds = archivedIds.filter(id => id !== payload.sessionId)
        return { archivedSessionIds: archivedIds }
      }
      return baseCall(operation, payload)
    })

    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall))
    fireEvent.click(screen.getByRole('menuitem', { name: '已归档会话' }))

    const archivedList = await screen.findByRole('list', { name: '已归档会话列表' })
    expect(within(archivedList).getAllByRole('listitem')[0]?.textContent).toContain(
      '待恢复的项目讨论',
    )

    const searchInput = screen.getByRole('searchbox', { name: '搜索已归档会话' })
    fireEvent.change(searchInput, { target: { value: '原项目' } })
    expect(within(archivedList).getAllByRole('listitem')).toHaveLength(1)

    const restoreButton = screen.getByRole('button', { name: '恢复会话: 待恢复的项目讨论' })
    fireEvent.click(restoreButton)
    expect(await screen.findByText('恢复失败，请重试')).toBeTruthy()
    expect(screen.getByRole('button', { name: '恢复会话: 待恢复的项目讨论' })).toBeTruthy()

    shouldFailRestore = false
    fireEvent.click(restoreButton)
    await screen.findByText('没有匹配的会话')
    expect(hostCall).toHaveBeenCalledWith('unarchiveSession', { sessionId: '归档会话' })
    expect(archivedIds).toEqual(['旧会话'])

    fireEvent.change(searchInput, { target: { value: '' } })
    expect(screen.getByRole('button', { name: '恢复会话: 较早的讨论' })).toBeTruthy()
    expect(screen.queryByText('恢复失败，请重试')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '永久删除会话: 较早的讨论' }))
    let confirmDialog = (await screen.findByText('永久删除会话？')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(within(confirmDialog).getByRole('button', { name: /取\s*消/u }))
    await waitFor(() => expect(screen.queryByText('永久删除会话？')).toBeNull())
    expect(hostCall.mock.calls.some(([op]) => op === 'deleteArchivedSession')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '永久删除会话: 较早的讨论' }))
    confirmDialog = (await screen.findByText('永久删除会话？')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(await within(confirmDialog).findByRole('button', { name: '永久删除' }))
    expect(await within(confirmDialog).findByText('无法写入会话目录')).toBeTruthy()
    expect(screen.getAllByText('无法写入会话目录')).toHaveLength(1)
    expect(screen.queryByText('归档会话操作未完成')).toBeNull()
    expect(screen.queryByText(/Error invoking remote method/u)).toBeNull()
    expect(archivedIds).toEqual(['旧会话'])

    shouldFailDelete = false
    fireEvent.click(await within(confirmDialog).findByRole('button', { name: '永久删除' }))
    await screen.findByText('暂无已归档会话')
    await waitFor(() => expect(screen.queryByText('永久删除会话？')).toBeNull())
    expect(hostCall).toHaveBeenCalledWith('deleteArchivedSession', { sessionId: '旧会话' })

    archivedIds = ['批量甲', '批量乙']
    failingBatchId = '批量乙'
    fireEvent.click(screen.getByRole('button', { name: '刷新已归档会话' }))
    await screen.findByRole('checkbox', { name: '全选' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(screen.getByText('已选 2 项')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '删除所选' }))
    const batchCancelDialog = (await screen.findByText('永久删除 2 个归档会话？')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(within(batchCancelDialog).getByRole('button', { name: /取\s*消/u }))
    expect(archivedIds).toEqual(['批量甲', '批量乙'])

    fireEvent.click(screen.getByRole('button', { name: '删除所选' }))
    const batchRetryDialog = (await screen.findByText('永久删除 2 个归档会话？')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(await within(batchRetryDialog).findByRole('button', { name: '永久删除' }))
    await screen.findByText('已删除 1 项，1 项未完成：无法写入会话目录')
    expect(archivedIds).toEqual(['批量乙'])
    expect(screen.getByText('已选 1 项')).toBeTruthy()

    failingBatchId = null
    fireEvent.click(await within(batchRetryDialog).findByRole('button', { name: '永久删除' }))
    await screen.findByText('暂无已归档会话')
  })

  it('独立呈现未归属历史会话区域，支持重新添加原目录以及归档会话', async () => {
    const baseCall = createStandardSettingsHostCall(true)
    let archivedIds: string[] = []
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'listSessions') {
        return {
          items: [
            {
              sessionId: 'orphan-1',
              title: '旧仓库孤儿会话',
              cwd: '/tmp/removed-repo',
              updatedAt: 200,
              blank: false,
            },
          ],
        }
      }
      if (operation === 'listWorkspaces') return { archivedSessionIds: archivedIds, items: [] }
      if (operation === 'createWorkspace') return { workspace: { workspaceId: 'restored-ws' } }
      if (operation === 'archiveSession') {
        archivedIds = ['orphan-1']
        return { archivedSessionIds: archivedIds }
      }
      return baseCall(operation, payload)
    })

    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall))
    fireEvent.click(screen.getByRole('menuitem', { name: '已归档会话' }))

    const orphanSection = await screen.findByRole('region', { name: '未归属历史会话' })
    expect(within(orphanSection).getByText('旧仓库孤儿会话')).toBeTruthy()

    fireEvent.click(within(orphanSection).getByRole('button', { name: '添加原目录' }))
    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('createWorkspace', { path: '/tmp/removed-repo' })
    })

    fireEvent.click(within(orphanSection).getByRole('button', { name: '归档' }))
    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('archiveSession', { sessionId: 'orphan-1' })
    })
  })
})
