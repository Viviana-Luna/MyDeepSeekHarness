/** 渲染进程中顶部标签和预设栏共用的透镜材质与折射几何。 */
import { LiquidGlassEngine, type LiquidGlassHost } from 'liquid-glass-web-react'

/** 按目标透镜宽度与设备像素比计算偶数位移图分辨率，并封顶至 1024 列控制编码开销。 */
export function resolveTabGlassQuality(width: number): number {
  return Math.min(1024, Math.max(512, Math.ceil((width * devicePixelRatio) / 2) * 2))
}

/** 测量初始选中项的渲染宽度与对应位移图分辨率，供挂载时一步初始化滤镜避免双次编码。 */
export function measureInitialTabGlass(
  root: HTMLElement,
  selector: string,
  fallbackWidth: number,
  useParent = false,
): { readonly hasTarget: boolean; readonly width: number; readonly quality: number } {
  const target = root.querySelector<HTMLElement>(selector)
  const bounds = (useParent ? (target?.parentElement ?? target) : target)?.getBoundingClientRect()
  const hasTarget = bounds !== undefined && bounds.width > 0
  const width = hasTarget ? bounds.width : fallbackWidth
  return { hasTarget, width, quality: resolveTabGlassQuality(width) }
}

/** 创建滤镜启停切换器，在无选中标签时停用材质滤镜并在恢复时复用同一 SVG 滤镜引用。 */
export function createTabGlassFilterToggle(
  filtered: HTMLElement,
  defsHost: HTMLElement,
): (enabled: boolean) => void {
  let savedFilter = filtered.style.filter
  return enabled => {
    if (!enabled) {
      if (filtered.style.filter !== '') {
        savedFilter = filtered.style.filter
        filtered.style.filter = ''
      }
      return
    }
    const filter = defsHost.querySelector('filter')
    if (filter !== null && filter.id !== '') {
      const nextFilter = `url("${new URL(`#${filter.id}`, document.baseURI).href}")`
      savedFilter = nextFilter
      if (filtered.style.filter !== nextFilter) filtered.style.filter = nextFilter
    } else if (filtered.style.filter === '' && savedFilter !== '') {
      filtered.style.filter = savedFilter
    }
  }
}

/** 创建同文档折射滤镜。调用方在控件卸载时销毁引擎。 */
export function createTabGlass(
  host: LiquidGlassHost,
  width: number,
  height: number,
  quality?: number,
) {
  const engine = new LiquidGlassEngine(host, {
    width,
    height,
    strength: 0.018,
    chromaticAberration: 0.16,
    depth: 8,
    curvature: 0.85,
    glow: 0.12,
    edgeHighlight: 0.35,
    specular: 0.7,
    ...(quality === undefined ? {} : { quality }),
  })
  const filter = host.defsHost.querySelector('filter')
  if (filter !== null) {
    // Electron 的内容安全策略允许当前文档的完整资源地址。
    host.filtered.style.filter = `url("${new URL(`#${filter.id}`, document.baseURI).href}")`
  }
  return engine
}

/** 同步拉伸折射区域和描边，复用原始位移图。每帧在引擎更新位置之后调用。 */
export function scaleTabGlass(
  lens: HTMLElement,
  regions: readonly SVGElement[],
  scaleX: number,
  scaleY: number,
): void {
  for (const region of regions) {
    const left = Number(region.getAttribute('x'))
    const top = Number(region.getAttribute('y'))
    const width = Number(region.getAttribute('width'))
    const height = Number(region.getAttribute('height'))
    region.setAttribute('x', String(left + (width * (1 - scaleX)) / 2))
    region.setAttribute('y', String(top + (height * (1 - scaleY)) / 2))
    region.setAttribute('width', String(width * scaleX))
    region.setAttribute('height', String(height * scaleY))
  }
  lens.style.transform += ` scale(${String(scaleX)}, ${String(scaleY)})`
}
