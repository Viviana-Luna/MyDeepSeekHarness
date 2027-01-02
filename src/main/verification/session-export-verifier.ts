/**
 * 真实 Electron 的会话导出验收：轨迹按钮、preload、IPC、本地 ZIP 和导入预览贯通。
 * 仅接管本次隔离窗口的保存对话框返回值，不操作用户文件；临时归档和解包目录在 finally 删除。
 */
/* oxlint-disable no-await-in-loop -- 按中央目录顺序校验并解包，避免并行读取放大日志内存占用。 */
import { dialog, type BrowserWindow } from 'electron'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { crc32, zstdDecompressSync } from 'node:zlib'
import { previewDshImport, type SessionImportCatalog } from '../../runtime/import/dsh-import.ts'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { collectSessionLogsForExport } from '../session-exports/session-log-discovery.ts'
import type { InstalledRuntime } from '../runtime/runtime-install.ts'
import { clickTrustedElement } from './desktop-verifier.ts'
import { pollRenderer } from './verification-wait.ts'

async function checkArchive(path: string, dataRoot: string, sessionId: string, unpacked: string) {
  const entries = await collectSessionLogsForExport(dataRoot, sessionId)
  const bytes = await readFile(path)
  const end = bytes.length - 22
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50)
    throw new Error('会话导出缺少 ZIP 结束记录')
  if (bytes.readUInt16LE(end + 10) !== entries.length) throw new Error('会话导出遗漏日志条目')
  let cursor = bytes.readUInt32LE(end + 16)
  for (const entry of entries) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('会话导出中央目录无效')
    const size = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    if (name !== entry.archivePath) throw new Error('会话导出条目路径与源日志不一致')
    const local = bytes.readUInt32LE(cursor + 42)
    const start = local + 30 + bytes.readUInt16LE(local + 26)
    const content = bytes.subarray(start, start + size)
    if (
      !content.equals(await readFile(entry.sourcePath)) ||
      crc32(content) !== bytes.readUInt32LE(cursor + 16)
    )
      throw new Error('会话导出字节或校验码与源日志不一致')
    const target = join(unpacked, entry.archivePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
    cursor += 46 + nameLength + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32)
  }
}

async function checkImportPreview(
  installation: InstalledRuntime,
  sourceHome: string,
  sessionId: string,
) {
  const format = (await import(
    pathToFileURL(
      join(
        installation.runtimeDirectory,
        'node_modules/@deepseek-ai/dsh-session-format-catalog/lib/index.js',
      ),
    ).href
  )) as {
    createSessionFormatCatalogWithChildren: (children: readonly unknown[]) => SessionImportCatalog
  }
  const preview = await previewDshImport({
    sourceHome,
    mydshHome: installation.mydshHome,
    sessionFormat: format.createSessionFormatCatalogWithChildren([]),
  })
  if (
    !preview.sessions.some(session => session.id === sessionId) ||
    preview.issues.some(issue => issue.severity === 'error')
  )
    throw new Error('真实会话的导出 ZIP 未通过核心格式目录的导入预览')
}

async function verifyPendingSelection(
  win: BrowserWindow,
  sessionId: string,
  latePath: string,
  cancel: () => void,
): Promise<void> {
  const opened = Promise.withResolvers<void>()
  const selection = Promise.withResolvers<Electron.SaveDialogReturnValue>()
  dialog.showSaveDialog = () => {
    opened.resolve()
    return selection.promise
  }
  const request = () =>
    win.webContents
      .executeJavaScript(`window.dshDesktop.sessionExports.save(${JSON.stringify(sessionId)})`)
      .then(
        () => '',
        (error: unknown) => String(error),
      )
  try {
    const pending = request()
    await opened.promise
    cancel()
    const cancelled = await Promise.race([pending, delay(2_000, '', { ref: false })])
    if (!cancelled.includes('验收取消会话日志导出'))
      throw new Error('取消导出未结束对原生对话框的等待')
    const duplicate = await Promise.race([request(), delay(2_000, '', { ref: false })])
    if (!duplicate.includes('已有会话日志正在导出或等待选择保存位置'))
      throw new Error('已取消但未关闭的保存对话框未阻止重复打开')
    selection.resolve({ canceled: false, filePath: latePath })
    await delay(50)
    if ((await readdir(dirname(latePath))).includes(basename(latePath)))
      throw new Error('取消后仍写入了迟到的保存路径')
  } finally {
    selection.resolve({ canceled: true, filePath: '' })
  }
}

async function openTrajectoryTabViaContextMenu(
  win: BrowserWindow,
  sessionId: string,
): Promise<void> {
  const rowReady = await pollRenderer<boolean>(win, {
    probe: `Boolean(
      document.querySelector('.project-session-list .session-row-shell[data-session-id=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']') ??
      document.querySelector('.pinned-session-group .session-row-shell[data-session-id=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']') ??
      document.querySelector('.session-tab[data-session-tab=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']'),
    )`,
    condition: 'state === true',
    timeoutMs: 3_000,
  })
  if (!rowReady.ok) {
    throw new Error('改名物化后的会话未出现在会话列表或工作标签中')
  }
  const clicked = (await win.webContents.executeJavaScript(`(async () => {
    const id = ${JSON.stringify(sessionId)}
    const target =
      document.querySelector('.project-session-list .session-row-shell[data-session-id=' + JSON.stringify(id) + ']') ??
      document.querySelector('.pinned-session-group .session-row-shell[data-session-id=' + JSON.stringify(id) + ']') ??
      document.querySelector('.session-tab[data-session-tab=' + JSON.stringify(id) + ']')?.closest('.session-tab-shell')
    if (!(target instanceof HTMLElement)) return false
    const rect = target.getBoundingClientRect()
    target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
    }))
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(
        node => node.textContent?.trim() === '查看轨迹',
      )
      if (item instanceof HTMLElement) {
        item.click()
        return true
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return false
  })()`)) as boolean
  if (!clicked) {
    throw new Error('右键菜单中未找到「查看轨迹」入口')
  }
}

async function closeTrajectoryTabBySessionId(win: BrowserWindow, sessionId: string): Promise<void> {
  const tabKey = `trajectory:${sessionId}`
  await win.webContents.executeJavaScript(`(() => {
    const tab = document.querySelector('[data-session-tab=' + ${JSON.stringify(JSON.stringify(tabKey))} + ']')
    tab?.closest('.session-tab-shell')?.querySelector('.session-tab-close')?.click()
  })()`)
  await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[data-session-tab=' + ${JSON.stringify(JSON.stringify(tabKey))} + ']') === null`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
}

async function verifyEmptyTrajectoryAndSeedRecords(
  win: BrowserWindow,
  sessionId: string,
  emit: (frame: DesktopSessionFrame) => void,
): Promise<void> {
  await openTrajectoryTabViaContextMenu(win, sessionId)
  const emptyTrajectoryClean = await pollRenderer<boolean>(win, {
    probe: `Boolean(
      document.querySelector('.work-tab-panel:not([hidden]) #trajectory-view') &&
      document.querySelector('[data-work-tab="trajectory"]') &&
      document.querySelector('.work-tab-panel:not([hidden]) .composer-dock') === null &&
      document.querySelector('[aria-label="导出日志"]') === null &&
      document.querySelector('[aria-label="搜索轨迹"]') === null &&
      document.querySelector('[aria-label="轨迹概览"]') === null &&
      document.querySelector('[aria-label="收起输入框"]') === null,
    )`,
    condition: 'state === true',
    timeoutMs: 2_500,
  })
  if (!emptyTrajectoryClean.ok) {
    throw new Error('空轨迹新标签页仍渲染了无效的控制按钮、工具栏或底部输入框')
  }
  const now = Date.now()
  emit({
    type: 'session/snapshot',
    sessionId,
    events: [
      { seq: 0, time: now, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 1,
        time: now + 5,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '触发轨迹记录用于导出验收' }],
          source: { kind: 'user' },
        },
      },
      { seq: 2, time: now + 10, type: 'turn/end', data: { turn: 1 } },
    ],
    lastSeq: 2,
    hasMore: false,
  })
  const exportReady = await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[aria-label="导出日志"]') !== null`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!exportReady.ok) throw new Error('有轨迹记录后未出现导出日志按钮')
}

const ZSTD_FRAME_MAGIC = 0xfd2fb528

function nextZstdFrameEnd(buffer: Buffer, start: number): number | null {
  let offset = start
  if (buffer.length - offset < 5) return null
  if (buffer.readUInt32LE(offset) !== ZSTD_FRAME_MAGIC) {
    throw new Error(`会话日志 Zstandard 帧魔数无效（偏移 ${String(offset)}）`)
  }
  const descriptor = buffer.readUInt8(offset + 4)
  offset += 5
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  let contentSizeBytes = 1 << contentSizeFlag
  if (contentSizeFlag === 0) contentSizeBytes = singleSegment ? 1 : 0
  const headerRest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  if (buffer.length - offset < headerRest) return null
  offset += headerRest
  for (;;) {
    if (buffer.length - offset < 3) return null
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 0x03
    const blockSize = blockHeader >>> 3
    const payloadBytes = blockType === 0x01 ? 1 : blockSize
    if (buffer.length - offset < payloadBytes) return null
    offset += payloadBytes
    if (lastBlock) break
  }
  if (checksum) {
    if (buffer.length - offset < 4) return null
    offset += 4
  }
  return offset
}

async function decodeSessionLogText(sourcePath: string): Promise<string> {
  const raw = await readFile(sourcePath)
  if (!sourcePath.endsWith('.zstd')) return raw.toString('utf8')
  const parts: Buffer[] = []
  let offset = 0
  while (offset < raw.length) {
    const end = nextZstdFrameEnd(raw, offset)
    if (end === null) break
    parts.push(zstdDecompressSync(raw.subarray(offset, end)))
    offset = end
  }
  return Buffer.concat(parts).toString('utf8')
}

function isTransientLogAbsenceError(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return true
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('要导出的会话已不存在') || message.includes('要导出的会话还没有可导出的日志')
  )
}

async function hasPersistedSessionSeq(
  dataRoot: string,
  sessionId: string,
  expectedSeq: number,
): Promise<boolean> {
  let entries
  try {
    entries = await collectSessionLogsForExport(dataRoot, sessionId)
  } catch (error) {
    if (isTransientLogAbsenceError(error)) return false
    throw error
  }
  const primary = entries.find(entry => entry.sessionId === sessionId)
  if (!primary) return false
  let text: string
  try {
    text = await decodeSessionLogText(primary.sourcePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    // 后台批写尚未刷完当前压缩帧时短暂重试，其他读取错误交由调用方超时汇总。
    return false
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { seq?: unknown }
      if (typeof parsed.seq === 'number' && parsed.seq >= expectedSeq) return true
    } catch {
      return false
    }
  }
  return false
}

async function materializeSessionLogForExport(
  win: BrowserWindow,
  dataRoot: string,
  sessionId: string,
): Promise<void> {
  // 空会话可能尚未物化到磁盘；用真实改名事件产生可导出的日志，并等待该 seq 实际落盘后再导出校验。
  const renamed = (await win.webContents.executeJavaScript(`(async () => {
    const sessionId = ${JSON.stringify(sessionId)}
    const { items } = await window.dshDesktop.host.call('listSessions', {})
    const title = items.find(item => item.sessionId === sessionId)?.title || '导出验收会话'
    return await window.dshDesktop.host.call('renameSession', { sessionId, title })
  })()`)) as { readonly title?: unknown; readonly seq?: unknown }
  if (typeof renamed?.seq !== 'number' || !Number.isSafeInteger(renamed.seq)) {
    throw new Error('改名物化会话未返回有效的事件序号')
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (await hasPersistedSessionSeq(dataRoot, sessionId, renamed.seq)) return
    await delay(40)
  }
  throw new Error(`改名物化后的会话日志（seq=${String(renamed.seq)}）未在预期时间内落盘`)
}

/**
 * 从当前隔离会话的轨迹按钮触发导出，校验原生对话框参数、结果提示、内容与取消路径。
 * 保存路径由验收临时返回，操作系统保存面板本身仍需人工交互验收。
 */
export async function verifySessionLogExport(
  win: BrowserWindow,
  options: {
    installation: InstalledRuntime
    sessionId: string
    emit: (frame: DesktopSessionFrame) => void
    markNonBlank?: () => void
    cancelPending: () => void
  },
): Promise<void> {
  const dataRoot = join(options.installation.mydshHome, 'data')
  await materializeSessionLogForExport(win, dataRoot, options.sessionId)
  options.markNonBlank?.()
  const directory = await mkdtemp(join(tmpdir(), 'mydsh-export-verify-'))
  const destination = join(directory, 'MyDSH-会话日志.zip')
  const originalDialog = dialog.showSaveDialog
  let cancel = false
  let dialogCount = 0
  dialog.showSaveDialog = (async (...args: unknown[]) => {
    const settings = args[1] as Electron.SaveDialogOptions
    if (settings.title !== '导出会话日志' || settings.filters?.[0]?.extensions[0] !== 'zip')
      throw new Error('会话导出未使用受限 ZIP 保存对话框')
    dialogCount += 1
    return { canceled: cancel, filePath: cancel ? undefined : destination }
  }) as typeof dialog.showSaveDialog
  try {
    await verifyEmptyTrajectoryAndSeedRecords(win, options.sessionId, options.emit)
    await clickTrustedElement(win, '[aria-label="导出日志"]')
    const completed = await win.webContents.executeJavaScript(`(async () => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (document.querySelector('#trajectory-view')?.textContent.includes('已导出 MyDSH-会话日志.zip')) return true
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return false
    })()`)
    if (!completed) throw new Error('轨迹导出按钮未呈现保存成功结果')
    const unpacked = join(directory, 'unpacked')
    await checkArchive(destination, dataRoot, options.sessionId, unpacked)
    await checkImportPreview(options.installation, unpacked, options.sessionId)
    cancel = true
    const result = await win.webContents.executeJavaScript(
      `window.dshDesktop.sessionExports.save(${JSON.stringify(options.sessionId)})`,
    )
    if (result.status !== 'cancelled' || dialogCount !== 2) throw new Error('会话导出取消路径失败')
    await verifyPendingSelection(
      win,
      options.sessionId,
      join(directory, '迟到的保存.zip'),
      options.cancelPending,
    )
    if ((await readdir(directory)).some(name => name.endsWith('.part')))
      throw new Error('会话导出取消后留下了半成品')
    console.log('desktop-shell-verify-local: session-export', {
      emptyTrajectoryClean: true,
      button: true,
      ipc: true,
      archive: true,
      importPreview: true,
      cancelled: true,
    })
  } finally {
    dialog.showSaveDialog = originalDialog
    await rm(directory, { recursive: true, force: true })
    if (!win.isDestroyed()) {
      await closeTrajectoryTabBySessionId(win, options.sessionId)
      options.emit({
        type: 'session/snapshot',
        sessionId: options.sessionId,
        events: [],
        lastSeq: 0,
        hasMore: false,
      })
    }
  }
}
