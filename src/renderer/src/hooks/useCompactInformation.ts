/**
 * 窄窗口信息栏断点 Hook：运行于 renderer，与 `layout.css` 共享 `1268px` 断点。
 * 订阅 `MediaQueryList` 的 `change` 事件并在组件卸载时移除监听。
 */
import { useSyncExternalStore } from 'react'

/** 与工作台布局样式表保持一致的窄视口媒体查询条件。 */
const COMPACT_INFORMATION_MEDIA_QUERY = '(max-width: 1268px)'

function subscribeCompactInformation(onChange: () => void): () => void {
  const mediaQuery = window.matchMedia(COMPACT_INFORMATION_MEDIA_QUERY)
  mediaQuery.addEventListener('change', onChange)
  return () => {
    mediaQuery.removeEventListener('change', onChange)
  }
}

function readCompactInformationSnapshot(): boolean {
  return window.matchMedia(COMPACT_INFORMATION_MEDIA_QUERY).matches
}

/**
 * 判断当前窗口是否处于收起右侧信息栏的窄窗口断点内。
 * 仅控制右栏并排能力与窗口按钮布局；输入区底部读数按容器自身宽度降级。
 */
export function useCompactInformation(): boolean {
  return useSyncExternalStore(
    subscribeCompactInformation,
    readCompactInformationSnapshot,
    readCompactInformationSnapshot,
  )
}
