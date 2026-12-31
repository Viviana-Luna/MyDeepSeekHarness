/**
 * 桌面目录选择器桥接服务：在后台 Runtime 注册与 DSH 一致的 `DirectoryPicker` 服务，
 * 将原生文件夹选择对话框转交给 Electron 主进程执行。
 * 不持有持久句柄；原生对话框生命周期与取消语义完全跟随调用方传入的 `AbortSignal`。
 */
import { DirectoryPicker } from '@deepseek-ai/dsh-host-directory-picker'

function createNativePickerCapability(exchange) {
  return Object.freeze({
    kind: 'native',
    pick(signal) {
      return exchange('directory.pick', {}, signal)
    },
  })
}

/**
 * 向 Cordis 上下文挂载桌面原生目录选择服务，保持 `WorkspaceController` 的公开契约不变。
 * @param {import('@deepseek-ai/cordis').Context} ctx 后台 Runtime 根上下文。
 * @param {(method: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<string | null>} exchange 与 Electron 主进程通信的系统调用函数。
 * @returns {import('@deepseek-ai/cordis').ForkScope} 插件挂载句柄，随父上下文释放。
 */
export function installDirectoryPicker(ctx, exchange) {
  const stableCapability = createNativePickerCapability(exchange)

  class MydshDirectoryPicker extends DirectoryPicker {
    // 能力描述符在服务存活期间保持同一引用，供上层控制器直接缓存。
    capability() {
      return stableCapability
    }
  }

  return ctx.plugin(MydshDirectoryPicker)
}
