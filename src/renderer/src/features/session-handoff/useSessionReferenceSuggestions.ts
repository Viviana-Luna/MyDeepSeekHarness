/**
 * 输入框 `@` 会话引用联想 Hook 与 ACP 出站消息会话快照解析器：运行在 renderer。
 * - 原生 `Composer` 与 ACP `AcpComposer` 共用同一份防抖候选拉取逻辑；
 * - ACP 发送消息前自动识别 `@[label](dsh-session:...)`、`@[label](mydsh-acp:...)` 及裸贴 `acp:...` ID，
 *   调用后台读取受字节预算约束的会话快照并前置 `<referenced-sessions>` 上下文。
 */
import { useEffect, useState } from 'react'
import {
  extractDesktopSessionMentions,
  renderBoundedSessionContextMarkdown,
  type DesktopSessionRefCandidate,
  type DesktopSessionSnapshotRead,
} from '../../../../shared/session-handoff.ts'

/** `@` 会话候选检索状态。 */
export interface SessionReferenceSuggestionsState {
  readonly status: 'idle' | 'loading' | 'ready'
  readonly candidates: readonly DesktopSessionRefCandidate[]
}

/** 根据活动 `@query` 防抖拉取跨引擎（原生 + ACP）可引用会话候选列表。 */
export function useSessionReferenceSuggestions(options: {
  readonly open: boolean
  readonly query: string
  readonly excludeRefId: string | null
  readonly currentCwd: string | null
}): SessionReferenceSuggestionsState {
  const { open, query, excludeRefId, currentCwd } = options
  const [state, setState] = useState<SessionReferenceSuggestionsState>({
    status: 'idle',
    candidates: [],
  })

  useEffect(() => {
    const api = window.dshDesktop?.sessionHandoff
    if (!open || api === undefined) {
      setState(previous =>
        previous.status === 'idle' ? previous : { status: 'idle', candidates: [] },
      )
      return
    }
    let active = true
    const timer = window.setTimeout(() => {
      setState(previous => ({ status: 'loading', candidates: previous.candidates }))
      void api
        .listCandidates(query, excludeRefId, currentCwd)
        .then(candidates => {
          if (active) setState({ status: 'ready', candidates })
        })
        .catch(() => {
          if (active) setState({ status: 'ready', candidates: [] })
        })
    }, 90)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [currentCwd, excludeRefId, open, query])

  return state
}

/**
 * 在 ACP 发送消息前解析用户显式插入的 `@[label](...)` 会话提及或裸贴 `acp:...` 会话 ID，
 * 读取受预算裁剪的只读快照并作为 `<referenced-sessions>` 上下文前置附加。
 */
export async function expandSessionReferencesForAcpPrompt(text: string): Promise<string> {
  const api = window.dshDesktop?.sessionHandoff
  if (!api || text.trim() === '') return text
  const extracted = extractDesktopSessionMentions(text, { includeNativeCanonical: true })
  if (extracted.mentions.length === 0) return text
  const snapshots = (
    await Promise.all(
      extracted.mentions
        .slice(0, 4)
        .map(item =>
          api.readSnapshot(item.refId, { maxTurns: 10, maxChars: 12_000 }).catch(() => null),
        ),
    )
  ).filter((item): item is DesktopSessionSnapshotRead => item !== null)
  if (snapshots.length === 0) return extracted.text
  const contextBlock = renderBoundedSessionContextMarkdown(snapshots)
  return `${contextBlock}\n\n---\n\n${extracted.text}`
}
