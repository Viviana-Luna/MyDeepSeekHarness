/**
 * SSH 底层传输适配器：运行在后台 Runtime，封装主机指纹计算、无认证指纹探测、受控连接建立与有界关闭。
 * 不读取用户 `~/.ssh` 配置，禁用键盘交互与 Agent 转发；所有新建 Client 由调用方通过 `closeClient` 释放。
 */
import { createHash } from 'node:crypto'
import { Client } from 'ssh2'
import type { ConnectConfig } from 'ssh2'
import type { SshProfile } from '../types.d.ts'

type SshEndpoint = Pick<SshProfile, 'host' | 'port' | 'username'>
type SshAuthPayload = Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'>

const READY_TIMEOUT_MS = 20_000
const KEEPALIVE_INTERVAL_MS = 15_000
const KEEPALIVE_MAX_MISSED = 3
const CLOSE_TIMEOUT_MS = 3_000

const closedClients = new WeakSet<Client>()

/** 将服务器公钥二进制字节编码为 OpenSSH 标准的 `SHA256:...` 无填充指纹字符串。 */
export function fingerprintOf(key: Buffer): string {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')
  return `SHA256:${digest}`
}

/**
 * 仅探测远端主机公钥指纹而不提交任何用户凭据；校验器始终返回 false 以在认证前终止握手。
 * @throws 调用方中止、网络不可达或服务端未提供主机公钥时抛出。
 */
export async function probeHost(target: SshEndpoint, signal: AbortSignal): Promise<string> {
  let observedFingerprint: string | undefined
  try {
    const client = await connectSsh(target, {}, signal, key => {
      observedFingerprint = fingerprintOf(key)
      return false
    })
    await closeClient(client)
  } catch (error) {
    signal.throwIfAborted()
    if (!observedFingerprint) throw error
  }
  if (!observedFingerprint) throw new Error('SSH 服务没有返回主机指纹')
  return observedFingerprint
}

/**
 * 建立受严格指纹校验与超时/取消保护的 ssh2 客户端连接。
 * 禁用本机 SSH Agent 转发和键盘交互认证，防止隐式借用宿主系统凭据。
 * @throws 指纹校验拒绝、认证失败、握手前断开或 `signal` 中止时抛出。
 */
export function connectSsh(
  target: SshEndpoint,
  auth: SshAuthPayload,
  signal: AbortSignal,
  verify: (key: Buffer) => boolean,
): Promise<Client> {
  signal.throwIfAborted()
  return new Promise<Client>((resolve, reject) => {
    const client = new Client()
    let settled = false
    let hostKeyRejected = false

    const settle = (error?: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (error) {
        client.destroy()
        reject(error)
        return
      }
      resolve(client)
    }

    const onAbort = (): void => {
      client.destroy()
      const reason = signal.reason instanceof Error ? signal.reason : new Error('SSH 连接已取消')
      settle(reason)
    }

    client.on('error', error => {
      const normalized = hostKeyRejected
        ? new Error('SSH 主机指纹不匹配，已阻止连接；请核对服务器身份')
        : error
      settle(normalized)
    })
    client.once('close', () => {
      closedClients.add(client)
      settle(new Error('SSH 连接在认证完成前关闭'))
    })
    client.once('ready', () => settle())
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      client.connect({
        ...target,
        ...auth,
        readyTimeout: READY_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: KEEPALIVE_MAX_MISSED,
        tryKeyboard: false,
        agentForward: false,
        hostVerifier: (key: Buffer) => {
          const accepted = verify(key)
          hostKeyRejected = !accepted
          return accepted
        },
      })
    } catch (error) {
      settle(error instanceof Error ? error : new Error('SSH 连接参数无效'))
    }
  })
}

/**
 * 销毁本地 SSH 客户端并等待底层 socket 关闭，最长等待 3 秒。
 * 仅确认本地句柄释放，不代表远端已脱离会话的后台进程必然结束。
 * @throws 超过 3 秒仍未触发 `close` 事件时抛出超时错误。
 */
export function closeClient(client: Client): Promise<void> {
  if (closedClients.has(client)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.destroy()
      reject(new Error('SSH 本地连接关闭超时，远端状态未知'))
    }, CLOSE_TIMEOUT_MS)
    client.once('close', () => {
      clearTimeout(timer)
      closedClients.add(client)
      resolve()
    })
    client.destroy()
  })
}
