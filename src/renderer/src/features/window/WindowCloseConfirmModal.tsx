/**
 * 主窗口关闭确认液态玻璃弹窗：在托盘激活且关闭偏好为「每次询问」时，
 * 让用户选择最小化到系统托盘、退出整个应用或取消，并可选记住本次选择不再提示。
 * 运行在 renderer；订阅主进程关闭确认通道并在组件卸载时释放监听。
 */
import { Button, Checkbox, Modal } from 'antd'
import { Minimize2, Power } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { DesktopClosePromptDecision } from '../../../../shared/appearance.ts'
import { PRODUCT_NAME } from '../../../../shared/product.ts'

/** 挂载于工作台根部的窗口关闭确认弹窗，由主进程 `closePromptRequested` 事件驱动显隐。 */
export function WindowCloseConfirmModal() {
  const [open, setOpen] = useState(false)
  const [remember, setRemember] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    const lifecycle = window.dshDesktop?.lifecycle
    if (lifecycle?.onClosePromptRequested === undefined) return
    return lifecycle.onClosePromptRequested(() => {
      setRemember(false)
      setSubmitting(false)
      setOpen(true)
    })
  }, [])

  const submit = useCallback(
    async (action: DesktopClosePromptDecision['action']) => {
      if (submitting) return
      setSubmitting(true)
      const payload: DesktopClosePromptDecision = {
        action,
        remember: action === 'cancel' ? false : remember,
      }
      setOpen(false)
      try {
        await window.dshDesktop?.lifecycle?.resolveClosePrompt?.(payload)
      } finally {
        setSubmitting(false)
      }
    },
    [remember, submitting],
  )

  return (
    <Modal
      open={open}
      centered
      destroyOnHidden
      width="min(440px, calc(100vw - 32px))"
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      title={`关闭窗口还是退出 ${PRODUCT_NAME}？`}
      footer={null}
      onCancel={() => {
        void submit('cancel')
      }}
    >
      <div className="window-close-confirm">
        <p className="window-close-confirm__desc">
          最小化到系统托盘后，后台会话与代理将继续运行，可随时从系统托盘重新打开窗口。
        </p>
        <label className="window-close-confirm__remember">
          <Checkbox
            checked={remember}
            disabled={submitting}
            onChange={event => {
              setRemember(event.target.checked)
            }}
          >
            <span>以后不再提示，按本次选择执行</span>
          </Checkbox>
          <small>随时可在「设置 → 通用设置」中重新更改。</small>
        </label>
        <div className="window-close-confirm__actions">
          <Button
            disabled={submitting}
            onClick={() => {
              void submit('cancel')
            }}
          >
            取消
          </Button>
          <div className="window-close-confirm__primary-group">
            <Button
              danger
              disabled={submitting}
              icon={<Power size={14} aria-hidden="true" />}
              data-close-prompt-action="quit"
              onClick={() => {
                void submit('quit')
              }}
            >
              退出应用
            </Button>
            <Button
              type="primary"
              autoFocus
              disabled={submitting}
              icon={<Minimize2 size={14} aria-hidden="true" />}
              data-close-prompt-action="tray"
              onClick={() => {
                void submit('tray')
              }}
            >
              最小化到托盘
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
