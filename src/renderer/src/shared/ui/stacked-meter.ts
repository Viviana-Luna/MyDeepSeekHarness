/**
 * 多段进度条像素预算分配器：将各分类占比映射为像素宽度，并为极小非零分段保留最小可见宽度，
 * 从较宽分段按余量比例借调像素，保证极小项不被压缩消失且总宽度绝不溢出容器。
 * 运行在 renderer；纯数学计算模块，无 DOM 或全局副作用。
 */

/** 多段进度条的单个原始数据分段。 */
export interface StackedMeterSegment {
  readonly id: string
  readonly label: string
  readonly value: number
  readonly kind?: string | undefined
  readonly detail?: string | undefined
}

/** 经像素预算分配后的单段绘制描述。 */
export interface AllocatedMeterSegment {
  readonly segment: StackedMeterSegment
  readonly widthPx: number
  readonly widthPercent: number
  readonly ratio: number
}

/** 像素预算分配参数。 */
export interface StackedMeterAllocationOptions {
  readonly capacity: number
  readonly totalWidthPx: number
  readonly minSegmentPx?: number | undefined
  readonly seamPx?: number | undefined
}

const DEFAULT_MIN_SEGMENT_PX = 4
const DEFAULT_SEAM_PX = 1

/** 按最小像素预算重分配各段宽度；当总容量或可用像素不足时自动安全退化。 */
export function allocateStackedMeterWidths(
  segments: readonly StackedMeterSegment[],
  options: StackedMeterAllocationOptions,
): readonly AllocatedMeterSegment[] {
  const positive = segments.filter(item => Number.isFinite(item.value) && item.value > 0)
  if (positive.length === 0) return []
  const sum = positive.reduce((total, item) => total + item.value, 0)
  const capacity = Math.max(options.capacity, sum, 1)
  const usedFraction = Math.min(1, sum / capacity)
  const seamPx = Math.max(0, options.seamPx ?? DEFAULT_SEAM_PX)
  const seamTotal = seamPx * Math.max(0, positive.length - 1)
  const totalWidthPx = Math.max(0, options.totalWidthPx)

  if (totalWidthPx <= seamTotal) {
    return positive.map(segment => ({
      segment,
      widthPx: 0,
      widthPercent: (segment.value / capacity) * 100,
      ratio: segment.value / capacity,
    }))
  }

  const filledBudgetPx = Math.max(0, totalWidthPx * usedFraction - seamTotal)
  const effectiveMinPx = Math.min(
    Math.max(1, options.minSegmentPx ?? DEFAULT_MIN_SEGMENT_PX),
    filledBudgetPx / positive.length,
  )
  const widths = positive.map(segment => (segment.value / sum) * filledBudgetPx)

  let deficit = 0
  let surplus = 0
  for (let index = 0; index < widths.length; index += 1) {
    const current = widths[index]!
    if (current < effectiveMinPx) {
      deficit += effectiveMinPx - current
      widths[index] = effectiveMinPx
    } else {
      surplus += current - effectiveMinPx
    }
  }

  if (deficit > 0 && surplus > 0) {
    const scale = Math.max(0, (surplus - deficit) / surplus)
    for (let index = 0; index < widths.length; index += 1) {
      const current = widths[index]!
      if (current > effectiveMinPx) {
        widths[index] = effectiveMinPx + (current - effectiveMinPx) * scale
      }
    }
  }

  return positive.map((segment, index) => {
    const widthPx = widths[index]!
    return {
      segment,
      widthPx,
      widthPercent:
        totalWidthPx > 0 ? (widthPx / totalWidthPx) * 100 : (segment.value / capacity) * 100,
      ratio: segment.value / capacity,
    }
  })
}
