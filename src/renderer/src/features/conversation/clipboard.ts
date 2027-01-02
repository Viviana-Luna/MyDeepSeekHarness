/**
 * 渲染进程剪贴板写入工具：为对话消息与代码块提供统一的纯文本复制能力。
 * 运行在 renderer；仅在回退复制路径中创建临时离屏 textarea，并在结束时立即移除且恢复原焦点。
 */

async function writeViaAsyncClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined') return false
  const clipboard = navigator.clipboard
  if (typeof clipboard?.writeText !== 'function') return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    // sandboxed Electron 或受限上下文中异步剪贴板可能被拒绝，回退到同步 copy 命令。
    return false
  }
}

function writeViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || document.body === null) return false
  if (typeof document.execCommand !== 'function') return false

  const previouslyFocused = document.activeElement
  const buffer = document.createElement('textarea')
  buffer.value = text
  buffer.setAttribute('readonly', '')
  buffer.style.position = 'fixed'
  buffer.style.left = '-9999px'
  document.body.appendChild(buffer)
  buffer.select()

  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    // 立即清空临时节点文本，避免复制敏感密钥走回退路径时在离屏 DOM 中残留明文。
    buffer.value = ''
    buffer.remove()
    if (previouslyFocused instanceof HTMLElement) {
      previouslyFocused.focus({ preventScroll: true })
    }
  }
}

/**
 * 将纯文本写入系统剪贴板；优先调用现代 Clipboard API，不可用或失败时回退到同步复制并恢复原焦点。
 */
export async function writeClipboard(text: string): Promise<boolean> {
  if (await writeViaAsyncClipboard(text)) return true
  return writeViaExecCommand(text)
}
