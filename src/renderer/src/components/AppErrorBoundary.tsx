/**
 * renderer 根级错误边界：运行于 Electron renderer，捕获子组件树渲染与生命周期异常，
 * 向用户呈现可恢复的降级界面。不持有外部订阅或定时器，无需额外释放。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'

interface AppErrorBoundaryProps {
  readonly children: ReactNode
}

interface AppErrorBoundaryState {
  readonly caughtError: Error | null
}

/**
 * 兜底捕获子组件渲染及生命周期中的未处理异常，并提供重新加载页面的恢复入口。
 * 异步 RPC 拒绝与事件回调异常仍由各业务模块自行处理，不会自动落入该边界。
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { caughtError: null }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { caughtError: error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('MyDSH renderer 启动失败：', error, info.componentStack)
  }

  private readonly handleReload = (): void => {
    window.location.reload()
  }

  override render(): ReactNode {
    const { caughtError } = this.state
    if (caughtError === null) return this.props.children

    return (
      <main className="fatal-screen" role="alert">
        <strong>桌面界面启动失败</strong>
        <p>{caughtError.message}</p>
        <button type="button" onClick={this.handleReload}>
          重新加载
        </button>
      </main>
    )
  }
}
