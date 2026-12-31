/**
 * 主进程 GitHub 协作 IPC 控制器：校验渲染进程来源、已授权项目边界及输入载荷，
 * 将请求安全转发至后台 `mydshGitHub/*` 服务，窗口关闭或主动释放时清理全部通道。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_GITHUB_CHANNELS,
  normalizeGitHubHost,
  parseGitHubCommentIssueRequest,
  parseGitHubCreatePrRequest,
  parseGitHubReviewPrRequest,
} from '../../shared/github.ts'
import { asRecord } from '../../shared/validation.ts'

/** 安装主进程 GitHub 控制器的依赖项。 */
export interface GitHubControllerOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly resolveProjectDirectory: (id: unknown) => string
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
}

/** 已安装的 GitHub IPC 控制器句柄。 */
export interface GitHubController {
  dispose(): void
}

function readRequiredProjectId(raw: unknown, resolveDir: (id: unknown) => string): string {
  const record = asRecord(raw)
  if (!record || typeof record.projectId !== 'string' || record.projectId.trim() === '') {
    throw new Error('缺少有效的项目标识')
  }
  const projectId = record.projectId.trim()
  resolveDir(projectId)
  return projectId
}

function readPositiveNumber(raw: unknown, field: string, label: string): number {
  const record = asRecord(raw)
  const value = record?.[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label}必须是正整数`)
  }
  return value
}

function readFilterOptions(raw: unknown): {
  readonly state?: 'open' | 'closed' | 'all'
  readonly query?: string
} {
  const record = asRecord(raw)
  const state =
    record?.state === 'open' || record?.state === 'closed' || record?.state === 'all'
      ? record.state
      : undefined
  const query =
    typeof record?.query === 'string' && record.query.trim().length <= 200
      ? record.query.trim()
      : undefined
  return { ...(state ? { state } : {}), ...(query ? { query } : {}) }
}

function registerGitHubReadHandlers(options: GitHubControllerOptions): void {
  const { assertSender, resolveProjectDirectory, runtimeCall } = options
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.status, async (event, raw: unknown) => {
    assertSender(event)
    const record = asRecord(raw)
    const projectId =
      typeof record?.projectId === 'string' && record.projectId.trim() !== ''
        ? record.projectId.trim()
        : undefined
    if (projectId !== undefined) resolveProjectDirectory(projectId)
    const host =
      typeof record?.host === 'string' && record.host.trim() !== ''
        ? normalizeGitHubHost(record.host)
        : undefined
    return runtimeCall('mydshGitHub/status', { projectId, host })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.listPrs, async (event, raw: unknown) => {
    assertSender(event)
    const projectId = readRequiredProjectId(raw, resolveProjectDirectory)
    const filter = readFilterOptions(raw)
    return runtimeCall('mydshGitHub/listPrs', { projectId, ...filter })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.getPrDetail, async (event, raw: unknown) => {
    assertSender(event)
    const projectId = readRequiredProjectId(raw, resolveProjectDirectory)
    const prNumber = readPositiveNumber(raw, 'prNumber', 'PR 编号')
    return runtimeCall('mydshGitHub/getPrDetail', { projectId, prNumber })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.getPrChecks, async (event, raw: unknown) => {
    assertSender(event)
    const projectId = readRequiredProjectId(raw, resolveProjectDirectory)
    const prNumber = readPositiveNumber(raw, 'prNumber', 'PR 编号')
    return runtimeCall('mydshGitHub/getPrChecks', { projectId, prNumber })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.listIssues, async (event, raw: unknown) => {
    assertSender(event)
    const projectId = readRequiredProjectId(raw, resolveProjectDirectory)
    const filter = readFilterOptions(raw)
    return runtimeCall('mydshGitHub/listIssues', { projectId, ...filter })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.getIssueDetail, async (event, raw: unknown) => {
    assertSender(event)
    const projectId = readRequiredProjectId(raw, resolveProjectDirectory)
    const issueNumber = readPositiveNumber(raw, 'issueNumber', 'Issue 编号')
    return runtimeCall('mydshGitHub/getIssueDetail', { projectId, issueNumber })
  })
}

function registerGitHubWriteHandlers(options: GitHubControllerOptions): void {
  const { assertSender, resolveProjectDirectory, runtimeCall } = options
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.savePat, async (event, raw: unknown) => {
    assertSender(event)
    const record = asRecord(raw)
    if (!record || typeof record.token !== 'string' || record.token.trim().length < 8) {
      throw new Error('请填写有效的 GitHub Personal Access Token')
    }
    const host =
      typeof record.host === 'string' && record.host.trim() !== ''
        ? normalizeGitHubHost(record.host)
        : undefined
    return runtimeCall('mydshGitHub/savePat', {
      request: { ...(host ? { host } : {}), token: record.token.trim() },
    })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.clearPat, async (event, raw: unknown) => {
    assertSender(event)
    const record = asRecord(raw)
    const host =
      typeof record?.host === 'string' && record.host.trim() !== ''
        ? normalizeGitHubHost(record.host)
        : undefined
    return runtimeCall('mydshGitHub/clearPat', { host })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.createPr, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseGitHubCreatePrRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshGitHub/createPr', { request: parsed })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.reviewPr, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseGitHubReviewPrRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshGitHub/reviewPr', { request: parsed })
  })
  ipcMain.handle(DESKTOP_GITHUB_CHANNELS.commentIssue, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseGitHubCommentIssueRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshGitHub/commentIssue', { request: parsed })
  })
}

/** 安装 GitHub / PR 协作私有 IPC 通道并在窗口关闭时自动释放。 */
export function installGitHubController(options: GitHubControllerOptions): GitHubController {
  registerGitHubReadHandlers(options)
  registerGitHubWriteHandlers(options)
  const channels = Object.values(DESKTOP_GITHUB_CHANNELS)
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const channel of channels) ipcMain.removeHandler(channel)
  }
  options.window.once('closed', dispose)
  return { dispose }
}
