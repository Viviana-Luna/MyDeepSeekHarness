/**
 * 自定义画布背景图 URL 解析与 Blob Object URL 生命周期管理。
 * 运行在 renderer；持有引用计数的 `blob:` Object URL 缓存，在背景更换、清除或组件卸载时
 * 通过 `URL.revokeObjectURL()` 释放底层内存，避免超过 2 MiB 的 Base64 Data URL 写入
 * CSS 自定义变量 `--canvas-image` 时被 Chromium 静默丢弃。
 */

interface CachedObjectUrl {
  readonly objectUrl: string
  refs: number
}

const SAFE_BACKGROUND_DATA_URL =
  /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/u

const objectUrlCache = new Map<string, CachedObjectUrl>()
const rootBindings = new WeakMap<HTMLElement, string>()

function decodeBackgroundDataUrlToBlob(dataUrl: string): Blob | null {
  if (typeof atob !== 'function' || typeof Blob !== 'function') return null
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex <= 0) return null
  const header = dataUrl.slice(0, commaIndex)
  const mimeMatch = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64$/u.exec(header)
  const mimeType = mimeMatch?.[1]
  if (mimeType === undefined) return null
  try {
    // 同步解码为二进制 Blob，避免经 `fetch(data:...)` 触碰 CSP `connect-src` 限制。
    const binary = atob(dataUrl.slice(commaIndex + 1))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return new Blob([bytes], { type: mimeType })
  } catch {
    return null
  }
}

/** 校验输入是否为受支持图片格式的合法 Base64 Data URL，拒绝任意外部或脚本协议。 */
export function isSafeBackgroundDataUrl(value: string | null | undefined): value is string {
  return typeof value === 'string' && SAFE_BACKGROUND_DATA_URL.test(value)
}

/**
 * 为合法的背景图 Data URL 获取可复用的短 `blob:` URL（引用计数 +1）。
 * 运行环境不支持 `URL.createObjectURL` 或解码异常时安全回退到原 Data URL。
 * 调用方在不再使用时必须配对调用 `releaseCanvasImageUrl(dataUrl)` 释放引用。
 */
export function acquireCanvasImageUrl(dataUrl: string): string {
  const existing = objectUrlCache.get(dataUrl)
  if (existing !== undefined) {
    existing.refs += 1
    return existing.objectUrl
  }
  if (typeof URL.createObjectURL !== 'function') return dataUrl
  const blob = decodeBackgroundDataUrlToBlob(dataUrl)
  if (blob === null) return dataUrl
  try {
    const objectUrl = URL.createObjectURL(blob)
    if (typeof objectUrl !== 'string' || objectUrl.length === 0) return dataUrl
    objectUrlCache.set(dataUrl, { objectUrl, refs: 1 })
    return objectUrl
  } catch {
    return dataUrl
  }
}

/** 归还一次 `acquireCanvasImageUrl` 获取的引用；引用归零时立即调用 `URL.revokeObjectURL` 释放。 */
export function releaseCanvasImageUrl(dataUrl: string): void {
  const existing = objectUrlCache.get(dataUrl)
  if (existing === undefined) return
  existing.refs -= 1
  if (existing.refs > 0) return
  objectUrlCache.delete(dataUrl)
  if (typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(existing.objectUrl)
  }
}

/**
 * 为目标根节点绑定当前自定义画布背景图，返回应写入 CSS 变量的值以及写入后执行的旧引用清理回调。
 * 先更新样式再调用 `finalize()`，避免换图期间提前吊销旧 Object URL 引起瞬时闪空。
 */
export function bindRootCanvasImageUrl(
  root: HTMLElement,
  dataUrl: string | null,
): { readonly cssValue: string; readonly finalize: () => void } {
  const previous = rootBindings.get(root) ?? null
  if (dataUrl === previous) {
    if (dataUrl === null) return { cssValue: 'none', finalize: () => {} }
    const active = objectUrlCache.get(dataUrl)?.objectUrl ?? dataUrl
    return { cssValue: `url("${active}")`, finalize: () => {} }
  }
  if (dataUrl === null) {
    rootBindings.delete(root)
    return {
      cssValue: 'none',
      finalize: () => {
        if (previous !== null) releaseCanvasImageUrl(previous)
      },
    }
  }
  const nextUrl = acquireCanvasImageUrl(dataUrl)
  rootBindings.set(root, dataUrl)
  return {
    cssValue: `url("${nextUrl}")`,
    finalize: () => {
      if (previous !== null) releaseCanvasImageUrl(previous)
    },
  }
}

/** 释放目标根节点当前绑定的画布背景 Object URL（用于外观系统卸载清理）。 */
export function unbindRootCanvasImageUrl(root: HTMLElement): void {
  const previous = rootBindings.get(root)
  if (previous === undefined) return
  rootBindings.delete(root)
  releaseCanvasImageUrl(previous)
}
