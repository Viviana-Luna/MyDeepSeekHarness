/**
 * 连接凭据与本地文件选择系统服务（运行在 Electron 主进程）：
 * 仅向应用自有 Runtime 开放凭据封包、解包、SSH 私钥导入与 SQLite 文件选取，不向 renderer 暴露解密能力。
 * 通过窗口级 `WeakSet` 互斥锁控制原生文件选择对话框并在取消信号触发时关闭 sheet；
 * 读取的私钥字节与本地主密钥 Buffer 均在 `finally` 中主动抹零。
 */
import { app, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from '../../shared/validation.ts'
import { cancelFileSheet } from '../window-controls.ts'
import { openCredential, sealCredential, type CredentialBinding } from './credential-envelope.ts'
import { createLocalKeyStorage, resolveLocalMasterKey } from './local-secret-key.ts'

/** 连接凭据请求可选上下文：可直接传入宿主窗口，或在测试中覆盖本地主密钥目录。 */
export type ConnectionSystemContext =
  BrowserWindow | { readonly win?: BrowserWindow; readonly localKeyDirectory?: string }

interface ResolvedContext {
  readonly win?: BrowserWindow
  readonly localKeyDirectory?: string
}

interface CredentialMethodSpec {
  readonly action: 'import-key' | 'seal' | 'open'
  readonly fixedPurpose?: string
  readonly allowedPurposes: readonly string[]
  readonly allowedKeys: readonly string[]
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const SSH_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u
const MAX_SSH_KEY_BYTES = 65_536

const SSH_PURPOSES = ['ssh-password', 'ssh-private-key', 'ssh-passphrase'] as const
const DATABASE_PURPOSES = ['database-password'] as const

const METHOD_SPECS: Readonly<Record<string, CredentialMethodSpec>> = {
  'ssh.import-key': {
    action: 'import-key',
    fixedPurpose: 'ssh-private-key',
    allowedPurposes: ['ssh-private-key'],
    allowedKeys: ['connectionId'],
  },
  'ssh.seal': {
    action: 'seal',
    allowedPurposes: SSH_PURPOSES,
    allowedKeys: ['connectionId', 'purpose', 'secret'],
  },
  'ssh.open': {
    action: 'open',
    allowedPurposes: SSH_PURPOSES,
    allowedKeys: ['connectionId', 'purpose', 'envelope'],
  },
  'database.seal': {
    action: 'seal',
    allowedPurposes: DATABASE_PURPOSES,
    allowedKeys: ['connectionId', 'purpose', 'secret'],
  },
  'database.open': {
    action: 'open',
    allowedPurposes: DATABASE_PURPOSES,
    allowedKeys: ['connectionId', 'purpose', 'envelope'],
  },
}

const LEGACY_KEYCHAIN_GUIDANCE =
  '该连接凭据仍使用旧版系统钥匙串加密；当前版本已停用系统钥匙串并改用本地受保护密钥文件，请点击「编辑连接」重新输入密码（或重新导入私钥）保存一次即可。'

const activeFileDialogs = new WeakSet<BrowserWindow>()

function assertSupportedPlatform(): void {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error('连接凭据目前仅支持 macOS 与 Windows')
  }
}

function normalizeContext(context?: ConnectionSystemContext): ResolvedContext {
  if (!context) return {}
  if ('isDestroyed' in context) return { win: context }
  return context
}

async function withExclusiveFileDialog<T>(options: {
  readonly win?: BrowserWindow
  readonly signal: AbortSignal
  readonly closedErrorMessage: string
  readonly dialogOptions: OpenDialogOptions
  readonly onSelected: (filePath: string | null) => Promise<T>
}): Promise<T> {
  const { win, signal, closedErrorMessage, dialogOptions, onSelected } = options
  if (!win || win.isDestroyed()) throw new Error(closedErrorMessage)
  if (activeFileDialogs.has(win)) throw new Error('请先完成当前文件选择')
  activeFileDialogs.add(win)
  const onAbort = () => {
    if (!win.isDestroyed()) cancelFileSheet(win)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const selected = await dialog.showOpenDialog(win, dialogOptions)
    signal.throwIfAborted()
    const pickedPath = selected.canceled ? null : (selected.filePaths[0] ?? null)
    return await onSelected(pickedPath)
  } finally {
    activeFileDialogs.delete(win)
    signal.removeEventListener('abort', onAbort)
  }
}

async function readValidatedSshKeyFile(filePath: string, signal: AbortSignal): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_SSH_KEY_BYTES) {
      throw new Error('私钥必须是小于 64 KiB 的普通文件')
    }
    // 多分配 1 字节用于探测文件在 stat 后是否被并发追加超过 64 KiB 上限。
    const buffer = Buffer.alloc(MAX_SSH_KEY_BYTES + 1)
    try {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      signal.throwIfAborted()
      if (bytesRead > MAX_SSH_KEY_BYTES) {
        throw new Error('私钥文件超过大小限制')
      }
      const keyText = buffer.subarray(0, bytesRead).toString('utf8')
      if (!SSH_PRIVATE_KEY_HEADER.test(keyText)) {
        throw new Error('文件不是支持的 SSH 私钥格式')
      }
      return keyText
    } finally {
      buffer.fill(0)
    }
  } finally {
    await handle.close()
  }
}

async function pickSshPrivateKey(signal: AbortSignal, win?: BrowserWindow): Promise<string | null> {
  return withExclusiveFileDialog({
    ...(win ? { win } : {}),
    signal,
    closedErrorMessage: '窗口已关闭，无法导入私钥',
    dialogOptions: {
      title: '选择 SSH 私钥',
      buttonLabel: '导入私钥',
      properties: ['openFile', 'dontAddToRecent'],
    },
    onSelected: async filePath => {
      if (filePath === null) return null
      return readValidatedSshKeyFile(filePath, signal)
    },
  })
}

async function pickSqliteFile(
  signal: AbortSignal,
  win?: BrowserWindow,
): Promise<{ path: string | null }> {
  return withExclusiveFileDialog({
    ...(win ? { win } : {}),
    signal,
    closedErrorMessage: '窗口已关闭，无法选择 SQLite 文件',
    dialogOptions: {
      title: '选择 SQLite 数据库文件',
      buttonLabel: '选择文件',
      properties: ['openFile', 'dontAddToRecent'],
      filters: [
        { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 's3db', 'sl3'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    },
    onSelected: async filePath => ({ path: filePath }),
  })
}

async function sealWithLocalMasterKey(
  secret: string,
  binding: CredentialBinding,
  keyDirectory: string,
) {
  const masterKey = await resolveLocalMasterKey(keyDirectory, true)
  try {
    return sealCredential(secret, binding, createLocalKeyStorage(masterKey))
  } finally {
    masterKey.fill(0)
  }
}

async function openStoredEnvelope(
  envelope: unknown,
  binding: CredentialBinding,
  keyDirectory: string,
): Promise<string> {
  const protection = isRecord(envelope) ? envelope.protection : undefined
  if (protection === 'local-key-file') {
    const masterKey = await resolveLocalMasterKey(keyDirectory, false)
    try {
      return openCredential(envelope, binding, createLocalKeyStorage(masterKey))
    } finally {
      masterKey.fill(0)
    }
  }
  if (protection === 'electron-safe-storage') {
    throw new Error(LEGACY_KEYCHAIN_GUIDANCE)
  }
  throw new Error('凭据格式无效或已损坏；请重新输入凭据并保存，原记录保持不变。')
}

function parseCredentialBinding(
  spec: CredentialMethodSpec,
  value: Record<string, unknown>,
): CredentialBinding {
  const connectionId = value.connectionId
  if (typeof connectionId !== 'string' || !UUID_PATTERN.test(connectionId)) {
    throw new Error('连接凭据身份无效')
  }
  const purpose = spec.fixedPurpose ?? value.purpose
  if (typeof purpose !== 'string' || !spec.allowedPurposes.includes(purpose)) {
    throw new Error('连接凭据用途无效')
  }
  if (Object.keys(value).some(key => !spec.allowedKeys.includes(key))) {
    throw new Error('连接凭据参数无效')
  }
  return { connectionId, purpose }
}

/**
 * 执行自有 Runtime 发起的连接凭据封包、解包或本地文件选取请求；不对 renderer 暴露解密入口。
 * 所有凭据均由本地受保护主密钥文件封装，不再访问系统钥匙串（`safeStorage`）。
 * @throws 平台不支持、参数越界、请求已取消、窗口已关闭或凭据校验失败时抛出。
 */
export async function connectionSystem(
  method: string,
  value: Record<string, unknown>,
  signal: AbortSignal,
  context?: ConnectionSystemContext,
): Promise<unknown> {
  const { win, localKeyDirectory } = normalizeContext(context)
  assertSupportedPlatform()
  signal.throwIfAborted()

  if (method === 'database.pick-sqlite') {
    if (Object.keys(value).length > 0) throw new Error('选择 SQLite 文件参数无效')
    return pickSqliteFile(signal, win)
  }

  const spec = METHOD_SPECS[method]
  if (!spec) throw new Error('未知连接凭据操作')

  const binding = parseCredentialBinding(spec, value)
  const keyDirectory = localKeyDirectory ?? join(app.getPath('userData'), 'connection-secrets')

  if (spec.action === 'import-key') {
    const privateKey = await pickSshPrivateKey(signal, win)
    return privateKey === null ? null : sealWithLocalMasterKey(privateKey, binding, keyDirectory)
  }
  if (spec.action === 'seal') {
    if (typeof value.secret !== 'string') throw new Error('连接凭据参数无效')
    return sealWithLocalMasterKey(value.secret, binding, keyDirectory)
  }
  return openStoredEnvelope(value.envelope, binding, keyDirectory)
}
