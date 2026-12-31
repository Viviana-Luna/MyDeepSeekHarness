/**
 * SSH 非交互命令执行器：运行在后台 Runtime，负责安全 cwd 包装、超时/中止控制、双端输出裁剪与凭据脱敏。
 * 每次调用创建独立的 exec 通道并在结束、超时或取消时立即销毁，与人工交互式 PTY 终端互不干扰。
 */
import type { Client, ClientChannel } from 'ssh2'

const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const MIN_EXEC_TIMEOUT_MS = 1_000
const MAX_EXEC_TIMEOUT_MS = 120_000
const MAX_STREAM_CAPTURE_BYTES = 512 * 1024
const STDOUT_BUDGET_BYTES = 26 * 1024
const STDERR_BUDGET_BYTES = 12 * 1024
const MIN_TRUNCATED_USABLE_BYTES = 256
const HEAD_RATIO = 0.6

const PRIVATE_KEY_PEM_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu

/** 远端命令执行结束后的结构化输出（已脱敏并受总字节上限约束）。 */
export interface RemoteExecResult {
  readonly exit_code: number | null
  readonly signal: string | null
  readonly timed_out: boolean
  readonly duration_ms: number
  readonly stdout: string
  readonly stderr: string
  readonly stdout_truncated: boolean
  readonly stderr_truncated: boolean
}

/** 发起非交互远端命令执行的配置入参。 */
export interface RemoteExecOptions {
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly signal: AbortSignal
}

class StreamAccumulator {
  private readonly chunks: Buffer[] = []
  private byteCount = 0
  public truncated = false

  append(chunk: Buffer): void {
    if (this.byteCount >= MAX_STREAM_CAPTURE_BYTES) {
      this.truncated = true
      return
    }
    const remaining = MAX_STREAM_CAPTURE_BYTES - this.byteCount
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining))
      this.byteCount += remaining
      this.truncated = true
      return
    }
    this.chunks.push(chunk)
    this.byteCount += chunk.length
  }

  readText(): string {
    return Buffer.concat(this.chunks, this.byteCount).toString('utf8')
  }
}

function escapePosixSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** 将可选工作目录与命令包装为保留退出码与行尾注释安全性的 POSIX Shell 表达式。 */
export function buildRemoteExecCommand(command: string, cwd?: string): string {
  if (!cwd) return command
  return `cd -- ${escapePosixSingleQuoted(cwd)} && {\n${command}\n}`
}

/** 过滤已解密的连接凭据及 PEM 私钥文本，防止远端回显意外泄漏敏感信息。 */
export function redactRemoteOutput(text: string, safeMessage: (message: string) => string): string {
  return safeMessage(text).replace(PRIVATE_KEY_PEM_PATTERN, '[已隐藏私钥内容]')
}

/** 按 60% 头部 + 40% 尾部的比例裁剪超长命令输出，保留开头上下文与尾部错误摘要。 */
export function boundStreamOutput(
  text: string,
  maxBytes: number,
  alreadyTruncated = false,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: alreadyTruncated }
  const noticePlaceholder = '\n... [输出已裁剪，省略约 000000 字节] ...\n'
  const usable = Math.max(
    MIN_TRUNCATED_USABLE_BYTES,
    maxBytes - Buffer.byteLength(noticePlaceholder, 'utf8'),
  )
  const headBytes = Math.floor(usable * HEAD_RATIO)
  const tailBytes = usable - headBytes
  const head = bytes.subarray(0, headBytes).toString('utf8')
  const tail = bytes.subarray(bytes.length - tailBytes).toString('utf8')
  const omitted = bytes.length - headBytes - tailBytes
  return {
    text: `${head}\n... [输出已裁剪，省略约 ${omitted} 字节] ...\n${tail}`,
    truncated: true,
  }
}

/**
 * 校验远端命令超时时间（毫秒）；未指定时默认返回 30,000 ms。
 * @throws 非整数或超出 1,000 至 120,000 范围时抛出。
 */
export function normalizeExecTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_EXEC_TIMEOUT_MS
  const valid =
    Number.isInteger(timeoutMs) &&
    timeoutMs >= MIN_EXEC_TIMEOUT_MS &&
    timeoutMs <= MAX_EXEC_TIMEOUT_MS
  if (!valid) {
    throw new Error(`timeout_ms 必须是 ${MIN_EXEC_TIMEOUT_MS} 至 ${MAX_EXEC_TIMEOUT_MS} 之间的整数`)
  }
  return timeoutMs
}

function terminateExecChannel(channel: ClientChannel | undefined): void {
  if (!channel) return
  try {
    channel.signal('INT')
  } catch {
    // 部分 SSH 服务端未实现远端信号请求，忽略并直接关闭通道。
  }
  channel.close()
  channel.destroy()
}

function buildExecResult(state: {
  stdout: StreamAccumulator
  stderr: StreamAccumulator
  safeMessage: (message: string) => string
  exitCode: number | null
  exitSignal: string | null
  timedOut: boolean
  startedAt: number
}): RemoteExecResult {
  const boundedOut = boundStreamOutput(
    redactRemoteOutput(state.stdout.readText(), state.safeMessage),
    STDOUT_BUDGET_BYTES,
    state.stdout.truncated,
  )
  const boundedErr = boundStreamOutput(
    redactRemoteOutput(state.stderr.readText(), state.safeMessage),
    STDERR_BUDGET_BYTES,
    state.stderr.truncated,
  )
  return {
    exit_code: state.exitCode,
    signal: state.exitSignal,
    timed_out: state.timedOut,
    duration_ms: Math.max(0, Date.now() - state.startedAt),
    stdout: boundedOut.text,
    stderr: boundedErr.text,
    stdout_truncated: boundedOut.truncated,
    stderr_truncated: boundedErr.truncated,
  }
}

/**
 * 在已认证的 SSH 客户端上执行单条非交互命令。
 * 超时时尝试投递 SIGINT 并返回 `timed_out: true` 及已收集输出；外部 `signal` 中止时直接拒绝。
 */
export function runRemoteExec(
  client: Client,
  safeMessage: (message: string) => string,
  input: RemoteExecOptions,
): Promise<RemoteExecResult> {
  input.signal.throwIfAborted()
  const timeoutMs = normalizeExecTimeoutMs(input.timeoutMs)
  const wrappedCommand = buildRemoteExecCommand(input.command, input.cwd)
  const startedAt = Date.now()

  return new Promise<RemoteExecResult>((resolve, reject) => {
    const stdout = new StreamAccumulator()
    const stderr = new StreamAccumulator()
    let channel: ClientChannel | undefined
    let settled = false
    let timedOut = false
    let exitCode: number | null = null
    let exitSignal: string | null = null

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal.removeEventListener('abort', onAbort)
      if (error) {
        reject(new Error(safeMessage(error.message)))
        return
      }
      resolve(
        buildExecResult({ stdout, stderr, safeMessage, exitCode, exitSignal, timedOut, startedAt }),
      )
    }

    const onAbort = (): void => {
      terminateExecChannel(channel)
      finish(new Error('SSH 命令执行已取消'))
    }

    const timer = setTimeout(() => {
      timedOut = true
      terminateExecChannel(channel)
      finish()
    }, timeoutMs)
    timer.unref?.()
    input.signal.addEventListener('abort', onAbort, { once: true })

    client.exec(wrappedCommand, (error, stream) => {
      if (error) {
        finish(error)
        return
      }
      if (settled) {
        stream.destroy()
        return
      }
      channel = stream
      stream.on('data', (chunk: Buffer) => stdout.append(chunk))
      stream.stderr.on('data', (chunk: Buffer) => stderr.append(chunk))
      stream.on('exit', (code: number | null, signalName?: string) => {
        exitCode = typeof code === 'number' ? code : null
        exitSignal = typeof signalName === 'string' && signalName ? signalName : null
      })
      stream.on('error', (streamError: Error) => finish(streamError))
      stream.once('close', (code?: number | null, signalName?: string) => {
        if (exitCode === null && typeof code === 'number') exitCode = code
        if (exitSignal === null && typeof signalName === 'string' && signalName) {
          exitSignal = signalName
        }
        finish()
      })
    })
  })
}
