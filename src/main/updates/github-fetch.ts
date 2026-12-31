/**
 * 受控 GitHub HTTP 请求助手：在主进程中集中校验证书协议、受信任域名、手工重定向跳转、
 * 限流状态与有界响应体读取，避免重复实现安全边界。
 */

const MAX_REDIRECT_COUNT = 5

/** 允许应用更新检查与安装包下载访问的受信任 HTTPS 域名白名单。 */
export const TRUSTED_GITHUB_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

/** 发起受控 GitHub 请求时的配置项。 */
export interface TrustedGitHubFetchOptions {
  readonly url: string
  readonly method?: 'GET' | 'HEAD'
  readonly fetchImpl?: typeof fetch | undefined
  readonly signal?: AbortSignal | undefined
  readonly allowNotFound?: boolean
  readonly actionLabel?: string
}

/**
 * 校验给定 URL 必须使用 `https:` 协议且主机名位于 GitHub 更新域名白名单内。
 * @throws URL 格式非法或不属于受信任域名时抛出中文错误。
 */
export function assertTrustedGitHubUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('更新链接格式无效。')
  }
  if (parsed.protocol !== 'https:' || !TRUSTED_GITHUB_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问不受信任的更新源：${parsed.hostname || rawUrl}`)
  }
  return parsed
}

async function inspectFetchResponse(
  response: Response,
  allowNotFound: boolean,
  actionLabel: string,
): Promise<Response | undefined> {
  if (response.status === 404) {
    await response.body?.cancel()
    if (allowNotFound) return undefined
    throw new Error('更新仓库尚未公开，暂时无法检查新版本。')
  }
  if (
    response.status === 429 ||
    (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
  ) {
    await response.body?.cancel()
    throw new Error('请求过于频繁，触发 GitHub 限流，请稍后重试。')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`${actionLabel}失败（HTTP ${String(response.status)}），请稍后重试。`)
  }
  return response
}

async function followOpaqueRedirectFallback(options: {
  currentUrl: string
  method: 'GET' | 'HEAD'
  fetchImpl: typeof fetch
  signal?: AbortSignal | undefined
  allowNotFound: boolean
  actionLabel: string
}): Promise<Response | undefined> {
  const { currentUrl, method, fetchImpl, signal, allowNotFound, actionLabel } = options
  const followed = await fetchImpl(currentUrl, {
    method,
    headers: { 'User-Agent': 'MyDSH' },
    redirect: 'follow',
    ...(signal === undefined ? {} : { signal }),
  })
  if (followed.url !== '') {
    assertTrustedGitHubUrl(followed.url)
  }
  return inspectFetchResponse(followed, allowNotFound, actionLabel)
}

/**
 * 受控请求 GitHub 资源：手工逐跳跟踪重定向（最多 5 跳）并逐跳校验白名单域名，
 * 若运行时将手动重定向隐匿为 `opaqueredirect`，则在兜底跟随后立即校验最终响应 URL。
 * @throws 命中非白名单域名、重定向过多、限流或 HTTP 错误时抛出中文错误。
 */
export async function fetchTrustedGitHubResource(
  options: TrustedGitHubFetchOptions,
): Promise<Response | undefined> {
  const {
    url,
    method = 'GET',
    fetchImpl = fetch,
    signal,
    allowNotFound = false,
    actionLabel = '请求更新',
  } = options
  let currentUrl = assertTrustedGitHubUrl(url).href
  /* oxlint-disable no-await-in-loop -- 重定向跳转必须逐跳串行跟随并校验目标域名。 */
  for (let hop = 0; hop <= MAX_REDIRECT_COUNT; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method,
      headers: { 'User-Agent': 'MyDSH' },
      redirect: 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
    if (response.type === 'opaqueredirect' || response.status === 0) {
      await response.body?.cancel()
      return followOpaqueRedirectFallback({
        currentUrl,
        method,
        fetchImpl,
        signal,
        allowNotFound,
        actionLabel,
      })
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null || location.trim() === '') {
        throw new Error('更新请求重定向缺少目标地址。')
      }
      if (hop === MAX_REDIRECT_COUNT) {
        throw new Error('更新请求重定向次数过多。')
      }
      currentUrl = assertTrustedGitHubUrl(new URL(location, currentUrl).href).href
      continue
    }
    return inspectFetchResponse(response, allowNotFound, actionLabel)
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error('更新请求重定向次数过多。')
}

/**
 * 在字节上限约束下流式读取文本响应体；超过限制时立刻取消底层流并抛出中文错误。
 */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    (!Number.isSafeInteger(Number(contentLength)) ||
      Number(contentLength) < 0 ||
      Number(contentLength) > maxBytes)
  ) {
    await response.body?.cancel()
    throw new Error(`${label}大小超出限制。`)
  }
  if (response.body === null) throw new Error(`${label}内容为空。`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    /* oxlint-disable no-await-in-loop -- 分块读取并及时取消超出大小限制的响应。 */
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(`${label}大小超出限制。`)
      }
      chunks.push(next.value)
    }
    /* oxlint-enable no-await-in-loop */
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}
