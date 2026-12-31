/**
 * 外观设置页的画布背景选择器：提供内置抽象肌理画布预设与自定义背景图片上传/清除入口。
 * 运行在 renderer；图片选择、裁剪与持久化完全委托给 WorkspaceStore 与主进程桌面桥。
 */
import { Check, ImagePlus, Trash2, Upload } from 'lucide-react'
import { useLayoutEffect, useState, type CSSProperties } from 'react'

import { DESKTOP_CANVAS_PRESETS, type DesktopCanvasPreset } from '../../../../shared/appearance.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopSettings } from '../../platform/contracts.ts'
import {
  acquireCanvasImageUrl,
  isSafeBackgroundDataUrl,
  releaseCanvasImageUrl,
} from '../appearance/canvas-image-url.ts'
import { CANVAS_PRESETS, resolveCanvasPreset } from '../appearance/canvas-presets.ts'
import { SettingRow, SettingsSection } from './SettingsPrimitives.tsx'

function resolveWindowAspectRatio(): number {
  const width = typeof window === 'undefined' ? 1_280 : Math.max(1, window.innerWidth)
  const height = typeof window === 'undefined' ? 800 : Math.max(1, window.innerHeight)
  return Math.min(6, Math.max(0.1, width / height))
}

function resolvePreviewStyle(presetId: DesktopCanvasPreset): CSSProperties {
  const preset = CANVAS_PRESETS[presetId]
  return {
    '--preset-bg-light': preset.lightGradient,
    '--preset-bg-dark': preset.darkGradient,
    '--preset-pattern-light': preset.lightPatternColor,
    '--preset-pattern-dark': preset.darkPatternColor,
    '--preset-pattern-fill-light': preset.lightPatternFill,
    '--preset-pattern-fill-dark': preset.darkPatternFill,
    '--preset-pattern-opacity-light': preset.hasPattern ? '0.24' : '0',
    '--preset-pattern-opacity-dark': preset.hasPattern ? '0.34' : '0',
    '--preset-pattern-image': preset.hasPattern ? preset.patternUrl : 'none',
    '--preset-pattern-size': preset.previewPatternSize,
  } as CSSProperties
}

function useCanvasThumbnailUrl(dataUrl: string | null): string | null {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null)
  useLayoutEffect(() => {
    if (dataUrl === null) {
      setResolvedUrl(null)
      return
    }
    const nextUrl = acquireCanvasImageUrl(dataUrl)
    setResolvedUrl(nextUrl)
    return () => {
      releaseCanvasImageUrl(dataUrl)
    }
  }, [dataUrl])
  return dataUrl === null ? null : (resolvedUrl ?? dataUrl)
}

/** 渲染画布预设缩略网格与自定义图片上传区块，供外观设置页嵌入。 */
export function CanvasBackgroundSection({ settings }: { readonly settings: DesktopSettings }) {
  const store = useWorkspaceStore()
  const [busy, setBusy] = useState(false)
  const activePreset = resolveCanvasPreset(settings.canvasPreset)
  const customCanvas = isSafeBackgroundDataUrl(settings.backgrounds.canvas)
    ? settings.backgrounds.canvas
    : null
  const hasCustomCanvas = customCanvas !== null
  const customCanvasUrl = useCanvasThumbnailUrl(customCanvas)

  const handleSelectPreset = async (presetId: DesktopCanvasPreset) => {
    if (busy) return
    setBusy(true)
    try {
      if (hasCustomCanvas) {
        await store.clearBackground('canvas')
      }
      if (settings.canvasPreset !== presetId) {
        await store.updateSettings({ canvasPreset: presetId })
      }
    } finally {
      setBusy(false)
    }
  }

  const handleUploadCanvas = async () => {
    if (busy) return
    setBusy(true)
    try {
      await store.chooseBackground('canvas', resolveWindowAspectRatio())
    } finally {
      setBusy(false)
    }
  }

  const handleClearCanvas = async () => {
    if (busy || !hasCustomCanvas) return
    setBusy(true)
    try {
      await store.clearBackground('canvas')
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection title="画布背景">
      <div className="canvas-preset-block">
        <div className="canvas-preset-block__head">
          <strong>内置画布样式</strong>
          <span>
            {hasCustomCanvas
              ? '当前正在使用自定义背景图，点选任意预设可立即切回。'
              : CANVAS_PRESETS[activePreset].detail}
          </span>
        </div>
        <div className="canvas-preset-grid" role="radiogroup" aria-label="画布样式预设">
          {DESKTOP_CANVAS_PRESETS.map(presetId => {
            const preset = CANVAS_PRESETS[presetId]
            const isSelected = !hasCustomCanvas && activePreset === presetId
            return (
              <button
                key={presetId}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-label={preset.label}
                disabled={busy}
                className={isSelected ? 'canvas-preset-card is-selected' : 'canvas-preset-card'}
                onClick={() => {
                  void handleSelectPreset(presetId)
                }}
              >
                <span
                  className="canvas-preset-card__preview"
                  data-has-pattern={preset.hasPattern ? 'true' : 'false'}
                  style={resolvePreviewStyle(presetId)}
                  aria-hidden="true"
                >
                  <span className="canvas-preset-card__mini-sidebar" />
                  <span className="canvas-preset-card__mini-chat">
                    <span className="canvas-preset-card__mini-bubble is-assistant" />
                    <span className="canvas-preset-card__mini-bubble is-user" />
                  </span>
                  {isSelected && (
                    <span className="canvas-preset-card__check">
                      <Check size={11} strokeWidth={2.75} />
                    </span>
                  )}
                </span>
                <span className="canvas-preset-card__label">{preset.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      <SettingRow
        title="自定义背景图片"
        description="支持 PNG、JPG、WebP，上传后自动按窗口比例居中裁切并保存在本机。"
      >
        <div className="canvas-upload-control">
          {hasCustomCanvas && customCanvasUrl !== null && (
            <span
              className="canvas-upload-thumb"
              style={{ backgroundImage: `url("${customCanvasUrl}")` }}
              aria-label="当前自定义画布预览"
            />
          )}
          <button
            type="button"
            className="canvas-upload-button"
            disabled={busy}
            onClick={() => {
              void handleUploadCanvas()
            }}
          >
            {hasCustomCanvas ? (
              <Upload size={13} aria-hidden="true" />
            ) : (
              <ImagePlus size={13} aria-hidden="true" />
            )}
            <span>{hasCustomCanvas ? '更换图片…' : '上传图片…'}</span>
          </button>
          {hasCustomCanvas && (
            <button
              type="button"
              className="canvas-upload-button canvas-upload-button--clear"
              disabled={busy}
              aria-label="清除自定义背景图"
              onClick={() => {
                void handleClearCanvas()
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>清除</span>
            </button>
          )}
        </div>
      </SettingRow>
    </SettingsSection>
  )
}
