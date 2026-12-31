/**
 * ChatGPT 订阅设置页：在 renderer 管理 OpenAI 官方 Sign In With ChatGPT（SIWC）授权流程、
 * 账号连接状态、订阅用量须知弹窗、可用模型目录刷新与外部用量管理入口。
 * 持有后台 `chatgpt/status` 轮询定时器与请求中止控制器，组件卸载时统一中止请求并清理定时器。
 */
import { Modal } from 'antd'
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  LoaderCircle,
  RotateCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatGPTStatus } from '../../../../../packages/llm/llm-chatgpt/types.d.ts'
import { callRemote } from '../../plugins/sdk.ts'
import { SettingsButton, SettingsPanel, SettingsSection, StatusDot } from './SettingsPrimitives.tsx'

const USAGE_URL = 'https://chatgpt.com/settings/usage'
const PRIVACY_URL = 'https://openai.com/policies/privacy-policy/'
const TERMS_URL = 'https://openai.com/policies/sign-in-with-chatgpt-terms/'
const AUTHORIZE_URL_PREFIX = 'https://auth.openai.com/api/accounts/authorize?'
const STATUS_POLL_INTERVAL_MS = 1_000

type ChatGPTAction = 'connect' | 'refresh' | 'disconnect' | 'forget' | 'acknowledgePlanUse'
type ConnectionTone = 'connected' | 'pending' | 'idle'
type StatusDotKind = 'positive' | 'warning' | 'neutral'

interface ConnectionVisualSummary {
  readonly dot: StatusDotKind
  readonly badge: string
  readonly title: string
  readonly summary: string
  readonly tone: ConnectionTone
}

function describeConnectionVisual(
  status: ChatGPTStatus | null,
  waiting: boolean,
): ConnectionVisualSummary {
  if (status === null) {
    return {
      dot: 'neutral',
      badge: '读取中',
      title: '正在核对连接状态…',
      summary: '正在从本机私有凭据与订阅服务读取当前授权情况。',
      tone: 'idle',
    }
  }
  if (waiting) {
    return {
      dot: 'warning',
      badge: '等待授权',
      title: status.account ? `等待授权 · ${status.account}` : '请在浏览器中完成授权',
      summary: '请在打开的 OpenAI 登录页面确认授权应用为 MyDSH，完成后会自动回到本机。',
      tone: 'pending',
    }
  }
  if (status.connected) {
    return {
      dot: 'positive',
      badge: '已连接',
      title: status.account ? `已连接 · ${status.account}` : '已连接 ChatGPT 订阅',
      summary: '访问令牌安全保存在本机 MyDSH 私有凭据文件中，可在模型选择器中切换订阅模型。',
      tone: 'connected',
    }
  }
  if (status.registered) {
    const badge = status.account !== null && !status.planEnabled ? '待授权订阅' : '待完成登录'
    const title =
      status.account === null ? '应用注册已保存，登录待完成' : `已保存账号注册 · ${status.account}`
    return {
      dot: 'warning',
      badge,
      title,
      summary: '访问令牌保存在本机 MyDSH 私有凭据文件中。关闭此页会取消尚未完成的授权。',
      tone: 'pending',
    }
  }
  return {
    dot: 'neutral',
    badge: '未连接',
    title: '尚未连接 ChatGPT 订阅',
    summary: '通过 OpenAI 官方登录流程授权 MyDSH 使用你的 ChatGPT 订阅额度。',
    tone: 'idle',
  }
}

function renderStatusEmblem(tone: ConnectionTone): ReactNode {
  if (tone === 'connected') return <CheckCircle2 size={20} />
  if (tone === 'pending') return <Clock size={20} />
  return <Sparkles size={20} />
}

function resolveBadgeDataState(dot: StatusDotKind): 'positive' | 'warning' | undefined {
  if (dot === 'positive') return 'positive'
  if (dot === 'warning') return 'warning'
  return undefined
}

function isTrustedAuthorizeUrl(url: string | null | undefined): url is string {
  // 仅放行 OpenAI 官方授权端点，避免状态载荷中出现非预期的外部跳转地址。
  return typeof url === 'string' && url.startsWith(AUTHORIZE_URL_PREFIX)
}

function useChatGPTConnection() {
  const [status, setStatus] = useState<ChatGPTStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lifetimeRef = useRef<AbortController | null>(null)
  const connectingRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const lifetime = new AbortController()
    lifetimeRef.current = lifetime
    let timer: ReturnType<typeof setTimeout> | undefined

    const pollStatus = async () => {
      try {
        const next = (await callRemote('chatgpt/status', {}, lifetime.signal)) as ChatGPTStatus
        if (!lifetime.signal.aborted) setStatus(next)
      } catch {
        if (!lifetime.signal.aborted) setError('无法读取 ChatGPT 连接状态，请重新打开设置')
      } finally {
        if (!lifetime.signal.aborted) {
          timer = setTimeout(() => {
            void pollStatus()
          }, STATUS_POLL_INTERVAL_MS)
        }
      }
    }

    void pollStatus()
    return () => {
      lifetime.abort()
      connectingRef.current?.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  const invoke = async (action: ChatGPTAction) => {
    const pageSignal = lifetimeRef.current?.signal
    if (!pageSignal || pageSignal.aborted) return

    const actionController = new AbortController()
    if (action === 'connect') connectingRef.current = actionController
    setBusy(true)
    setError(null)

    try {
      const combinedSignal = AbortSignal.any([pageSignal, actionController.signal])
      const next = (await callRemote(`chatgpt/${action}`, {}, combinedSignal)) as ChatGPTStatus
      if (!pageSignal.aborted) setStatus(next)
    } catch {
      if (!pageSignal.aborted && !actionController.signal.aborted) {
        setError('ChatGPT 操作未完成，请检查连接后重试')
      }
    } finally {
      if (connectingRef.current === actionController) connectingRef.current = null
      if (!pageSignal.aborted) setBusy(false)
    }
  }

  const cancelAuthorization = () => {
    connectingRef.current?.abort()
    void callRemote('chatgpt/cancel', {}, lifetimeRef.current?.signal).catch(() => undefined)
  }

  return {
    status,
    busy,
    error,
    waiting: Boolean(status?.connecting) || connectingRef.current !== null,
    invoke,
    cancelAuthorization,
  }
}

function PlanUsageNoticeModal({
  open,
  busy,
  onAcknowledge,
}: {
  readonly open: boolean
  readonly busy: boolean
  onAcknowledge(): void
}) {
  return (
    <Modal
      open={open}
      centered
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      title="正在使用 ChatGPT 订阅"
      okText="知道了"
      cancelButtonProps={{ style: { display: 'none' } }}
      confirmLoading={busy}
      onOk={onAcknowledge}
      onCancel={onAcknowledge}
    >
      <div className="chatgpt-notice-modal">
        <p>
          MyDSH 中符合条件的模型请求会使用你的 ChatGPT
          订阅额度。对话中的工具结果和摘要请求也可能计入用量。
        </p>
        <p>你可以在 ChatGPT 中查看 MyDSH 的用量、调整应用限额或撤销访问。</p>
        <a className="chatgpt-link-pill" href={USAGE_URL} target="_blank" rel="noreferrer">
          <span>管理 ChatGPT 用量</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </a>
      </div>
    </Modal>
  )
}

function ConnectionActionsBar({
  status,
  busy,
  waiting,
  needsPlanAuth,
  onAct,
}: {
  readonly status: ChatGPTStatus
  readonly busy: boolean
  readonly waiting: boolean
  readonly needsPlanAuth: boolean
  onAct(action: ChatGPTAction): void
}) {
  const primaryLabel = needsPlanAuth ? '授权订阅用量' : '继续使用 ChatGPT'
  const disabled = busy || waiting

  return (
    <div className="chatgpt-status-actions">
      <SettingsButton
        variant="primary"
        disabled={disabled}
        loading={busy && !waiting}
        onClick={() => {
          onAct('connect')
        }}
      >
        {primaryLabel}
      </SettingsButton>
      {status.registered && !status.connected && (
        <SettingsButton
          variant="subtle"
          disabled={disabled}
          onClick={() => {
            onAct('forget')
          }}
        >
          移除本机账号注册
        </SettingsButton>
      )}
      {status.connected && (
        <SettingsButton
          variant="subtle"
          disabled={disabled}
          onClick={() => {
            onAct('disconnect')
          }}
        >
          断开连接
        </SettingsButton>
      )}
    </div>
  )
}

function ConnectionStatusBanners({
  waiting,
  authorizationUrl,
  needsPlanAuth,
  errorText,
  onCancel,
}: {
  readonly waiting: boolean
  readonly authorizationUrl: string | null | undefined
  readonly needsPlanAuth: boolean
  readonly errorText: string | null
  onCancel(): void
}) {
  return (
    <>
      {waiting && (
        <div className="chatgpt-banner" data-tone="neutral" role="status">
          <div className="chatgpt-banner__head">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <strong>在浏览器中完成授权</strong>
          </div>
          <p>请确认授权的应用是 MyDSH。完成后会自动返回本机，等待超过 10 分钟需重新连接。</p>
          <div className="chatgpt-banner__actions">
            {isTrustedAuthorizeUrl(authorizationUrl) && (
              <a
                className="chatgpt-link-pill chatgpt-link-pill--accent"
                href={authorizationUrl}
                target="_blank"
                rel="noreferrer"
              >
                <span>打开 ChatGPT 授权页面</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
            <SettingsButton variant="subtle" onClick={onCancel}>
              取消授权
            </SettingsButton>
          </div>
        </div>
      )}

      {needsPlanAuth && (
        <div className="chatgpt-banner" data-tone="warning" role="status">
          <div className="chatgpt-banner__head">
            <Clock size={15} aria-hidden="true" />
            <strong>尚未授权使用订阅</strong>
          </div>
          <p>
            账号身份已保存。点击“授权订阅用量”，在浏览器中允许 MyDSH 使用你的 ChatGPT
            订阅后才能调用模型。
          </p>
        </div>
      )}

      {errorText !== null && (
        <div className="chatgpt-banner" data-tone="error" role="alert">
          <div className="chatgpt-banner__head">
            <AlertCircle size={15} aria-hidden="true" />
            <strong>连接提示</strong>
          </div>
          <p>{errorText}</p>
        </div>
      )}
    </>
  )
}

function ChatGPTConnectionCard({
  status,
  busy,
  waiting,
  error,
  onAct,
  onCancel,
}: {
  readonly status: ChatGPTStatus | null
  readonly busy: boolean
  readonly waiting: boolean
  readonly error: string | null
  onAct(action: ChatGPTAction): void
  onCancel(): void
}) {
  const visual = describeConnectionVisual(status, waiting)
  const needsPlanAuth =
    status !== null && status.registered && status.account !== null && !status.planEnabled
  const errorText = error ?? status?.message ?? null

  return (
    <SettingsSection
      surface="bare"
      title="账号连接"
      description="通过 OpenAI 官方登录流程，授权 MyDSH 使用你的 ChatGPT 订阅。"
    >
      <SettingsPanel padding="none" className="chatgpt-hero-card" data-tone={visual.tone}>
        <div className="chatgpt-status-header">
          <div className="chatgpt-status-emblem" data-tone={visual.tone} aria-hidden="true">
            {renderStatusEmblem(visual.tone)}
          </div>
          <div className="chatgpt-status-copy">
            <div className="chatgpt-status-title-row">
              <strong>{visual.title}</strong>
              <span className="settings-state-label" data-state={resolveBadgeDataState(visual.dot)}>
                <StatusDot state={visual.dot} />
                {visual.badge}
              </span>
            </div>
            <p>{visual.summary}</p>
          </div>
          {status !== null && (
            <ConnectionActionsBar
              status={status}
              busy={busy}
              waiting={waiting}
              needsPlanAuth={needsPlanAuth}
              onAct={onAct}
            />
          )}
        </div>

        <ConnectionStatusBanners
          waiting={waiting}
          authorizationUrl={status?.authorizationUrl}
          needsPlanAuth={needsPlanAuth}
          errorText={errorText}
          onCancel={onCancel}
        />

        <div className="chatgpt-privacy-footer">
          <div className="chatgpt-privacy-copy">
            <ShieldCheck size={15} aria-hidden="true" />
            <p>
              登录后，MyDSH
              在本机保存账号标识和授权令牌，用于连接与续期。你发送的内容，以及当前任务需要的项目指令、历史和工具结果，会随请求发送给
              OpenAI。MyDSH 不上传授权令牌到自己的服务器；登录本身不会启动模型任务。
            </p>
          </div>
          <div className="chatgpt-policy-links">
            <a className="chatgpt-link-pill" href={PRIVACY_URL} target="_blank" rel="noreferrer">
              <span>OpenAI 隐私政策</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </a>
            <a className="chatgpt-link-pill" href={TERMS_URL} target="_blank" rel="noreferrer">
              <span>订阅接入条款</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </a>
          </div>
        </div>
      </SettingsPanel>
    </SettingsSection>
  )
}

function ChatGPTModelsCard({
  models,
  busy,
  waiting,
  onRefresh,
}: {
  readonly models: ChatGPTStatus['models']
  readonly busy: boolean
  readonly waiting: boolean
  onRefresh(): void
}) {
  return (
    <SettingsSection
      surface="bare"
      title="账号模型"
      description="目录来自当前账号；连接后可在通用模型选择器中选择。支持文本与工具调用；图片输入仅对目录明确支持图片的模型开放。"
      action={
        <SettingsButton
          variant="subtle"
          icon={<RotateCw size={13} aria-hidden="true" />}
          disabled={busy || waiting}
          onClick={onRefresh}
        >
          刷新模型目录
        </SettingsButton>
      }
    >
      <SettingsPanel padding="none" className="chatgpt-model-card">
        {models.length === 0 ? (
          <div className="chatgpt-model-empty" role="status">
            <Cpu size={18} aria-hidden="true" />
            <span>暂无可用模型</span>
          </div>
        ) : (
          <ul className="chatgpt-model-list" aria-label="ChatGPT 可用模型目录">
            {models.map(model => (
              <li key={model.id} className="chatgpt-model-row">
                <div className="chatgpt-model-identity">
                  <strong>{model.name}</strong>
                  <code>{model.id}</code>
                </div>
                <div className="chatgpt-model-badges">
                  <span className="chatgpt-meta-chip">
                    上下文 {model.contextWindow.toLocaleString()} Token
                  </span>
                  <span className="chatgpt-meta-chip">
                    {model.reasoningEfforts.length > 0
                      ? model.reasoningEfforts.join(' / ')
                      : '模型默认推理'}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsPanel>
    </SettingsSection>
  )
}

function ChatGPTUsageCard() {
  return (
    <SettingsSection
      surface="bare"
      title="订阅用量"
      description="用量和应用限额由 ChatGPT 管理。断开连接会撤销当前登录并清除本机令牌，保留注册信息以便下次登录。"
    >
      <SettingsPanel padding="none" className="chatgpt-usage-card">
        <div className="chatgpt-usage-copy">
          <strong>ChatGPT 用量与授权管理</strong>
          <small>在 OpenAI 账号页查看应用限额、使用记录，或随时撤销 MyDSH 的访问授权。</small>
        </div>
        <a
          className="chatgpt-link-pill chatgpt-link-pill--button"
          href={USAGE_URL}
          target="_blank"
          rel="noreferrer"
        >
          <span>管理 ChatGPT 用量与 MyDSH 访问权限</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </a>
      </SettingsPanel>
    </SettingsSection>
  )
}

/**
 * ChatGPT 订阅账号连接、SIWC 授权、可用模型与用量管理页面。
 * 支持独立展示，或在插件管理详情页以 `embedded` 模式嵌入（省略重复主标题）。
 */
export function ChatGPTSettings({ embedded = false }: { readonly embedded?: boolean } = {}) {
  const connection = useChatGPTConnection()

  return (
    <div
      className={embedded ? 'settings-page chatgpt-settings--embedded' : 'settings-page'}
      data-chatgpt-settings
    >
      <PlanUsageNoticeModal
        open={connection.status?.needsPlanNotice === true && !connection.waiting}
        busy={connection.busy}
        onAcknowledge={() => {
          void connection.invoke('acknowledgePlanUse')
        }}
      />

      {!embedded && (
        <header className="settings-page__heading">
          <h2>ChatGPT 订阅</h2>
          <p>连接 ChatGPT 账号，使用订阅可用的 GPT 模型。</p>
        </header>
      )}

      <ChatGPTConnectionCard
        status={connection.status}
        busy={connection.busy}
        waiting={connection.waiting}
        error={connection.error}
        onAct={action => {
          void connection.invoke(action)
        }}
        onCancel={connection.cancelAuthorization}
      />

      {connection.status?.connected && (
        <ChatGPTModelsCard
          models={connection.status.models}
          busy={connection.busy}
          waiting={connection.waiting}
          onRefresh={() => {
            void connection.invoke('refresh')
          }}
        />
      )}

      <ChatGPTUsageCard />
    </div>
  )
}
