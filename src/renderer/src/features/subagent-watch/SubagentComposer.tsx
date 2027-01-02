/**
 * 子代理底部消息输入区：运行在 renderer。
 * 直接复用主对话同一套 `.composer-dock` / `.composer-card` / `.send-button` / `.stop-button` 样式与按键习惯
 * （隐藏模型、权限与加号控制项），支持跟随全局 `busyEnter` 在运行中插话或排队，空闲时直接续聊，并在发送失败时还原草稿。
 */
import { ArrowUp, LoaderCircle, Square } from 'lucide-react'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import type { SubagentMessageDelivery } from './useNativeSubagentStream.ts'

/** `SubagentComposer` 组件属性。 */
export interface SubagentComposerProps {
  readonly draft: string
  readonly onDraftChange: (value: string) => void
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined
  readonly isRunning: boolean
  readonly sending: boolean
  readonly canStop: boolean
  readonly error: string | null
  readonly onClearError: () => void
  readonly onRequestStop: () => void
  readonly onSend: (text: string, delivery: SubagentMessageDelivery) => Promise<boolean>
}

const SINGLE_LINE_HEIGHT_PX = 36
const MAX_TEXTAREA_HEIGHT_PX = 180
const noopSubscribe = () => () => undefined

function useBusyEnterPreference(): SubagentMessageDelivery {
  const store = useWorkspaceStore()
  const subscribe = typeof store.subscribe === 'function' ? store.subscribe : noopSubscribe
  const getSnapshot = useCallback(
    () => (store.getSnapshot?.()?.busyEnter === 'steer' ? 'steer' : 'queue'),
    [store],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function resolveDelivery(
  isRunning: boolean,
  busyEnter: SubagentMessageDelivery,
  accelerated: boolean,
): SubagentMessageDelivery {
  if (!isRunning) return 'queue'
  if (!accelerated) return busyEnter
  return busyEnter === 'queue' ? 'steer' : 'queue'
}

function resolveSubagentPlaceholder(
  isRunning: boolean,
  busyEnter: SubagentMessageDelivery,
): string {
  if (isRunning) {
    return busyEnter === 'steer'
      ? 'Enter 插话发送，Cmd/Ctrl + Enter 加入队列…'
      : 'Enter 加入队列，Cmd/Ctrl + Enter 插话发送…'
  }
  return '向子代理发送消息，Shift + Enter 换行…'
}

/** 渲染与主对话外观一致、精简掉模型/权限控制器的子代理输入卡片。 */
export function SubagentComposer({
  draft,
  onDraftChange,
  textareaRef,
  isRunning,
  sending,
  canStop,
  error,
  onClearError,
  onRequestStop,
  onSend,
}: SubagentComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement>(null)
  const inputRef = textareaRef ?? internalRef
  const busyEnter = useBusyEnterPreference()
  const [composing, setComposing] = useState(false)

  useLayoutEffect(() => {
    const element = inputRef.current
    if (element === null) return
    element.style.flex = 'none'
    element.style.height = '0px'
    const measured = Math.min(
      MAX_TEXTAREA_HEIGHT_PX,
      Math.max(SINGLE_LINE_HEIGHT_PX, element.scrollHeight),
    )
    element.style.height = `${String(measured)}px`
    element.style.removeProperty('flex')
  }, [draft, inputRef])

  const hasText = draft.trim().length > 0
  const canSubmit = hasText && !sending

  const submit = async (accelerated: boolean) => {
    if (!canSubmit) return
    const delivery = resolveDelivery(isRunning, busyEnter, accelerated)
    const textToSend = draft
    onDraftChange('')
    const accepted = await onSend(textToSend, delivery)
    if (!accepted) {
      // 发送失败时还原草稿，避免丢失用户输入。
      onDraftChange(textToSend)
    }
    inputRef.current?.focus()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || composing || event.nativeEvent.isComposing) {
      return
    }
    event.preventDefault()
    void submit(event.metaKey || event.ctrlKey)
  }

  return (
    <div className="composer-dock" data-subagent-composer-dock="true">
      <div className="composer-dock__body">
        <section
          className="composer-card"
          aria-label="子代理消息输入"
          data-subagent-composer="true"
          data-composer-ready="true"
        >
          {error !== null && (
            <AppAlert
              tone="error"
              title="操作未完成"
              floating
              dismissAfterMs={8_000}
              onClose={onClearError}
            >
              {error}
            </AppAlert>
          )}
          <textarea
            ref={inputRef}
            rows={1}
            value={draft}
            disabled={sending}
            aria-label="向子代理发送消息"
            placeholder={resolveSubagentPlaceholder(isRunning, busyEnter)}
            onChange={event => {
              onDraftChange(event.currentTarget.value)
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={handleKeyDown}
          />
          <footer>
            <div className="composer-tools" />
            <div className="composer-actions">
              {isRunning && canStop && (
                <ElasticPress hoverSwell>
                  <button
                    className="stop-button"
                    type="button"
                    aria-label="停止运行"
                    title="停止运行"
                    onClick={onRequestStop}
                  >
                    <Square size={11} fill="currentColor" aria-hidden="true" />
                  </button>
                </ElasticPress>
              )}
              {(!isRunning || hasText) && (
                <ElasticPress hoverSwell>
                  <button
                    className="send-button"
                    type="button"
                    aria-label="发送"
                    disabled={!canSubmit}
                    onClick={() => {
                      void submit(false)
                    }}
                  >
                    {sending ? (
                      <LoaderCircle className="spin" size={17} aria-hidden="true" />
                    ) : (
                      <ArrowUp size={19} aria-hidden="true" />
                    )}
                  </button>
                </ElasticPress>
              )}
            </div>
          </footer>
        </section>
      </div>
    </div>
  )
}
