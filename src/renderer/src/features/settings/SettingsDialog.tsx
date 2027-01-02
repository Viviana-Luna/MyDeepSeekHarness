/**
 * 设置中心对话框宿主：运行在 renderer，承接分类侧栏导航、弹性指示条、配置文件直达入口与分页渲染。
 * 内部内容随弹窗打开挂载并在关闭销毁，确保侧栏指示条首次定位准确，焦点限制与归还由 Modal 统一托管。
 */
import { Menu, Modal } from 'antd'
import { FileCode2, LoaderCircle, RotateCw, X } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  contributionKey,
  PluginBoundary,
  PluginIconView,
  usePluginSettings,
} from '../../plugins/react.tsx'
import type { SettingsContribution } from '../../plugins/registry.ts'
import { useSelectionWorm } from '../../shared/ui/useSelectionWorm.ts'
import { SettingsButton } from './SettingsPrimitives.tsx'
import { useSettingsCenter } from './useSettingsCenter.ts'
import './settings.css'

interface SettingsDialogProps {
  /** 外观分类归桌面设置域持有；调用方可注入自定义外观节点以解耦设置中心与外观实现。 */
  readonly appearance?: ReactNode
}

type SettingsCenterHandle = ReturnType<typeof useSettingsCenter>

function renderActiveSectionContent(options: {
  readonly section: string
  readonly sections: readonly SettingsContribution[]
  readonly appearance: ReactNode | undefined
  readonly settings: SettingsCenterHandle
}): ReactNode {
  const { section, sections, appearance, settings } = options
  if (section === 'appearance' && appearance !== undefined) return appearance
  const matched = sections.find(item => item.id === section)
  if (matched === undefined) return null
  const PageComponent = matched.component
  return (
    <PluginBoundary key={contributionKey(matched)} name={matched.label}>
      <PageComponent {...settings} />
    </PluginBoundary>
  )
}

function SettingsDialogHeader({
  hasDocument,
  saving,
  onOpenDocument,
  onClose,
}: {
  readonly hasDocument: boolean
  readonly saving: string | null
  onOpenDocument(): void
  onClose(): void
}) {
  return (
    <header className="settings-dialog__header">
      <h1 id="settings-dialog-title">设置</h1>
      <div className="settings-dialog__actions">
        {hasDocument && (
          <SettingsButton
            variant="ghost"
            icon={<FileCode2 size={14} aria-hidden="true" />}
            disabled={saving !== null}
            loading={saving === 'open-document'}
            onClick={onOpenDocument}
          >
            打开配置文件
          </SettingsButton>
        )}
        <SettingsButton
          variant="ghost"
          shape="circle"
          aria-label="关闭设置"
          icon={<X size={18} aria-hidden="true" />}
          onClick={onClose}
        />
      </div>
    </header>
  )
}

function SettingsNavigationRail({
  section,
  sections,
  onSelectSection,
}: {
  readonly section: string
  readonly sections: readonly SettingsContribution[]
  onSelectSection(nextSection: string): void
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const wormRef = useSelectionWorm({
    containerRef: trackRef,
    activeSelector: '.ant-menu-item-selected, [aria-current="page"]',
    activeKey: `${section}:${String(sections.length)}`,
  })

  return (
    <nav className="settings-nav" aria-label="设置分类">
      <div className="settings-nav__track" ref={trackRef}>
        <Menu
          className="settings-nav__items"
          mode="inline"
          inlineIndent={12}
          styles={{ itemContent: { marginInlineStart: 10 } }}
          selectedKeys={[section]}
          items={sections.map(({ id, label, icon }) => ({
            key: id,
            label,
            icon: (
              <span className="settings-nav__icon">
                <PluginIconView icon={icon} name={label} size={17} />
              </span>
            ),
            'aria-current': section === id ? 'page' : undefined,
          }))}
          onClick={({ key }) => {
            onSelectSection(key)
          }}
        />
        <span ref={wormRef} className="settings-nav__worm" aria-hidden="true" hidden />
      </div>
    </nav>
  )
}

function SettingsDialogFrame({
  section,
  sections,
  appearance,
  settings,
  onUserInteract,
  onSelectSection,
  onClose,
}: {
  readonly section: string
  readonly sections: readonly SettingsContribution[]
  readonly appearance?: ReactNode
  readonly settings: SettingsCenterHandle
  onUserInteract(): void
  onSelectSection(section: string): void
  onClose(): void
}) {
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const { state, load, openDocument } = settings

  useEffect(() => {
    if (scrollContainerRef.current !== null) scrollContainerRef.current.scrollTop = 0
  }, [section])

  const activeContent = renderActiveSectionContent({ section, sections, appearance, settings })

  return (
    <div
      className="settings-dialog__frame"
      onPointerDownCapture={onUserInteract}
      onKeyDownCapture={onUserInteract}
      onFocusCapture={onUserInteract}
    >
      <SettingsDialogHeader
        hasDocument={state.document?.hasDocument === true}
        saving={state.saving}
        onOpenDocument={() => {
          void openDocument()
        }}
        onClose={onClose}
      />

      <SettingsNavigationRail
        section={section}
        sections={sections}
        onSelectSection={onSelectSection}
      />

      <div className="settings-content" data-section={section} ref={scrollContainerRef}>
        {state.loading && (
          <div className="settings-loading" role="status">
            <LoaderCircle className="spin" size={16} aria-hidden="true" />
            正在读取运行时能力…
          </div>
        )}
        {state.error !== null && (
          <div className="settings-global-error" role="alert">
            <div>
              <strong>部分设置未能加载</strong>
              <p>{state.error}</p>
            </div>
            <SettingsButton
              variant="ghost"
              disabled={state.loading}
              icon={<RotateCw size={14} aria-hidden="true" />}
              onClick={() => {
                void load()
              }}
            >
              重试
            </SettingsButton>
          </div>
        )}
        <GlassForm surface="field" className="settings-form-host">
          {activeContent}
        </GlassForm>
      </div>
    </div>
  )
}

/** 桌面设置中心弹窗组件；打开时引导初始焦点至当前导航项，关闭后自动归还焦点给触发控件。 */
export function SettingsDialog({ appearance }: SettingsDialogProps) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [section, setSection] = useState('general')
  const settings = useSettingsCenter()
  const sections = usePluginSettings()
  const userInteractedRef = useRef(false)

  useEffect(() => {
    if (snapshot.settingsOpen) userInteractedRef.current = false
  }, [snapshot.settingsOpen])

  useEffect(() => {
    if (sections.length > 0 && !sections.some(item => item.id === section)) {
      setSection('general')
    }
  }, [sections, section])

  useEffect(() => {
    if (!snapshot.settingsOpen || snapshot.settingsSection === null) return
    if (sections.some(item => item.id === snapshot.settingsSection)) {
      setSection(snapshot.settingsSection)
    }
    if (snapshot.settingsFocusProjectId === null) {
      store.clearSettingsTarget()
    }
  }, [
    sections,
    snapshot.settingsFocusProjectId,
    snapshot.settingsOpen,
    snapshot.settingsSection,
    store,
  ])

  const closeDialog = () => {
    store.closeSettings()
  }

  return (
    <Modal
      className="settings-dialog"
      classNames={{
        header: 'visually-hidden',
        container: 'settings-dialog__container mydsh-glass-dialog',
        body: 'settings-dialog__body',
        mask: 'mydsh-glass-mask',
      }}
      title="设置"
      open={snapshot.settingsOpen}
      centered
      width="min(860px, calc(100vw - 48px))"
      footer={null}
      closable={false}
      mask={{ closable: true }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      destroyOnHidden
      onCancel={closeDialog}
      afterOpenChange={open => {
        // 仅在弹窗刚打开、用户尚未交互且焦点仍停留在对话框容器上时落位到当前菜单项，避免动画结束后抢走表单焦点。
        const dialog = document.querySelector('.settings-dialog[role="dialog"]')
        if (open && !userInteractedRef.current && dialog === document.activeElement) {
          dialog?.querySelector<HTMLElement>('[aria-current="page"]')?.focus()
        }
      }}
    >
      {snapshot.settingsOpen && (
        <SettingsDialogFrame
          section={section}
          sections={sections}
          appearance={appearance}
          settings={settings}
          onUserInteract={() => {
            userInteractedRef.current = true
          }}
          onSelectSection={nextSection => {
            userInteractedRef.current = true
            setSection(nextSection)
          }}
          onClose={closeDialog}
        />
      )}
    </Modal>
  )
}
