/**
 * ACP 协议级登录、切换账号与退出登录通用按钮组：支持一键主登录、多认证方式悬浮菜单、
 * 登录中进度与取消按钮，以及已就绪状态下的重新登录/退出登录入口。
 * 运行在 renderer；复用于插件设置页、空态工作区、输入区告警与会话内鉴权失效卡片。
 */
import { Button } from 'antd'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  LoaderCircle,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCw,
  X,
} from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { SettingsButton } from '../settings/SettingsPrimitives.tsx'
import menuStyles from '../composer/ComposerControls.module.css'
import { useOptionalAcp } from './AcpProvider.tsx'
import { localizeAcpAuthMethod, pickPrimaryAcpAuthMethod } from './acp-auth.ts'
import type { AcpAuthMethod, AcpEngineProfile, AcpProbeResult } from './acp-types.ts'

/** `AcpAuthActions` 组件属性定义。 */
export interface AcpAuthActionsProps {
  readonly profile: Pick<AcpEngineProfile, 'id' | 'name' | 'builtin'>
  readonly probe: AcpProbeResult | undefined
  readonly mode: 'login' | 'relogin' | 'account'
  readonly loginLabel?: string
  readonly disabled?: boolean
  readonly isAuthenticating: boolean
  readonly isLoggingOut?: boolean
  readonly onAuthenticate: (methodId: string | null, forceLogoutFirst?: boolean) => void
  readonly onCancelAuth: () => void
  readonly onLogout?: () => void
}

function AcpAuthMethodMenu(props: {
  readonly menuId: string
  readonly open: boolean
  readonly anchorRef: { readonly current: HTMLButtonElement | null }
  readonly methods: readonly AcpAuthMethod[]
  readonly label: string
  readonly onDismiss: () => void
  readonly onPick: (methodId: string) => void
}) {
  const { menuId, open, anchorRef, methods, label, onDismiss, onPick } = props
  return (
    <AnchoredMenu
      id={menuId}
      open={open}
      anchorRef={anchorRef}
      side="bottom"
      align="end"
      motion="morph"
      className={`${menuStyles.menu ?? ''} acp-auth-menu`.trim()}
      label={label}
      onDismiss={onDismiss}
    >
      <div className={menuStyles.modelList}>
        {methods.map(method => {
          const localized = localizeAcpAuthMethod(method)
          return (
            <button
              key={method.id}
              type="button"
              role="menuitem"
              className={`${menuStyles.modelOption ?? ''} acp-auth-menu-item`.trim()}
              onClick={() => {
                onDismiss()
                onPick(method.id)
              }}
            >
              <span className="acp-menu-row__main">
                <strong>{localized.label}</strong>
                {localized.description && <small>{localized.description}</small>}
              </span>
            </button>
          )
        })}
      </div>
    </AnchoredMenu>
  )
}

/** 渲染 ACP 引擎的登录 / 重新登录 / 退出登录动作按钮组。 */
export function AcpAuthActions(props: AcpAuthActionsProps) {
  const {
    profile,
    probe,
    mode,
    loginLabel,
    disabled = false,
    isAuthenticating,
    isLoggingOut = false,
    onAuthenticate,
    onCancelAuth,
    onLogout,
  } = props
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const dismiss = useCallback(() => setMenuOpen(false), [])

  const methods = probe?.authMethods ?? []
  const primary = pickPrimaryAcpAuthMethod(profile, probe)
  const forceLogoutFirst = mode === 'account'

  if (isAuthenticating) {
    return (
      <span className="acp-auth-actions" data-acp-auth-state="authenticating">
        <Button
          type={mode === 'account' ? 'default' : 'primary'}
          size="small"
          disabled
          icon={<LoaderCircle size={13} className="spin" aria-hidden="true" />}
        >
          正在登录…
        </Button>
        <Button size="small" icon={<X size={13} aria-hidden="true" />} onClick={onCancelAuth}>
          取消
        </Button>
      </span>
    )
  }

  if (isLoggingOut) {
    return (
      <span className="acp-auth-actions" data-acp-auth-state="logging-out">
        <Button
          size="small"
          disabled
          icon={<LoaderCircle size={13} className="spin" aria-hidden="true" />}
        >
          正在退出…
        </Button>
      </span>
    )
  }

  const defaultButtonText = mode === 'login' ? '登录' : '重新登录'
  const buttonText = loginLabel ?? defaultButtonText
  const showMethodPicker = methods.length > 1
  const primaryIcon =
    mode === 'account' ? (
      <RefreshCw size={13} aria-hidden="true" />
    ) : (
      <LogIn size={13} aria-hidden="true" />
    )

  return (
    <span className="acp-auth-actions" data-acp-auth-mode={mode}>
      <span className="acp-auth-split">
        <Button
          type={mode === 'account' ? 'default' : 'primary'}
          size="small"
          disabled={disabled}
          icon={primaryIcon}
          onClick={() => onAuthenticate(primary?.id ?? null, forceLogoutFirst)}
        >
          {buttonText}
        </Button>
        {showMethodPicker && (
          <Button
            ref={triggerRef}
            type={mode === 'account' ? 'default' : 'primary'}
            size="small"
            className="acp-auth-split__caret"
            disabled={disabled}
            aria-label="选择其他登录方式"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            icon={<ChevronDown size={12} aria-hidden="true" />}
            onClick={() => setMenuOpen(open => !open)}
          />
        )}
      </span>
      {mode === 'account' && onLogout && (
        <Button
          size="small"
          disabled={disabled}
          icon={<LogOut size={13} aria-hidden="true" />}
          onClick={onLogout}
        >
          退出登录
        </Button>
      )}
      {showMethodPicker && (
        <AcpAuthMethodMenu
          menuId={menuId}
          open={menuOpen && !disabled}
          anchorRef={triggerRef}
          methods={methods}
          label={`选择 ${profile.name} 登录方式`}
          onDismiss={dismiss}
          onPick={methodId => onAuthenticate(methodId, forceLogoutFirst)}
        />
      )}
    </span>
  )
}

/** 渲染会话时间轴内联鉴权失效卡片，提供一键重新登录、其他认证方式菜单与恢复状态反馈。 */
export function AcpAuthNoticeCard(props: {
  readonly text: string
  readonly createdAt: number
  readonly sessionId?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly onRetryLastTurn?: (() => Promise<boolean> | void) | undefined
}) {
  const { text, createdAt, sessionId, profileId, onRetryLastTurn } = props
  const acp = useOptionalAcp()
  const [reauthenticated, setReauthenticated] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const triggerRetry = () => {
    if (!onRetryLastTurn || retrying) return
    setRetrying(true)
    void Promise.resolve(onRetryLastTurn()).finally(() => setRetrying(false))
  }
  const targetProfileId = profileId ?? acp?.selectedProfileId ?? null
  const profile =
    targetProfileId !== null
      ? (acp?.profiles.find(entry => entry.id === targetProfileId) ?? {
          id: targetProfileId,
          name: 'ACP 引擎',
          builtin: null,
        })
      : null
  const probe = profile ? acp?.probes[profile.id] : undefined
  const isAuthenticating = profile !== null && acp?.authenticatingProfileId === profile.id
  const recovered =
    !isAuthenticating &&
    (reauthenticated || (probe?.available === true && probe.checkedAt > createdAt))

  if (!profile || !acp?.authenticateProfile || !acp.cancelAuthentication) {
    return <div className="acp-notice acp-notice--error">{text}</div>
  }

  return (
    <div
      className="acp-notice acp-notice--error acp-notice--auth"
      role="alert"
      data-acp-auth-notice="true"
    >
      <div className="acp-notice__head">
        <AlertCircle size={15} aria-hidden="true" />
        <span>{text}</span>
      </div>
      <div className="acp-notice__actions">
        {recovered ? (
          <>
            <span className="acp-notice__resolved" role="status">
              <CheckCircle2 size={14} aria-hidden="true" />
              已完成重新登录，可以继续发送消息
            </span>
            {onRetryLastTurn && (
              <SettingsButton
                variant="subtle"
                size="sm"
                icon={<RotateCw size={13} aria-hidden="true" />}
                loading={retrying}
                onClick={triggerRetry}
              >
                重试
              </SettingsButton>
            )}
          </>
        ) : (
          <AcpAuthActions
            profile={profile}
            probe={probe}
            mode="relogin"
            isAuthenticating={isAuthenticating}
            onAuthenticate={methodId => {
              void acp
                .authenticateProfile?.(profile.id, { methodId, sessionId: sessionId ?? null })
                .then(result => {
                  if (result?.authenticated) setReauthenticated(true)
                })
            }}
            onCancelAuth={() => {
              acp.cancelAuthentication?.(profile.id)
            }}
          />
        )}
      </div>
    </div>
  )
}
