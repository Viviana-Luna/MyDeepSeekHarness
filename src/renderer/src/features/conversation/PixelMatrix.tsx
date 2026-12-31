/**
 * 3×3 状态点阵装饰组件：为等待、思考与检索态提供纯视觉动画指示。
 * 运行在 renderer；纯无状态渲染组件，不持有定时器、订阅或外部状态。
 */
import type { CSSProperties } from 'react'
import styles from './PixelMatrix.module.css'

/** 点阵动画风格变体。 */
type PixelMatrixVariant = 'wave' | 'star' | 'scan'

interface MatrixCellSpec {
  readonly index: number
  readonly isCenter: boolean
  readonly isCross: boolean
  readonly wavePhase: number
  readonly scanPhase: number
}

const GRID_SIDE = 3

const MATRIX_CELLS: readonly MatrixCellSpec[] = Array.from(
  { length: GRID_SIDE * GRID_SIDE },
  (_, index) => {
    const row = Math.floor(index / GRID_SIDE)
    const column = index % GRID_SIDE
    return {
      index,
      isCenter: index === 4,
      isCross: index % 2 === 1,
      wavePhase: row + column,
      scanPhase: column,
    }
  },
)

/** 渲染 3×3 运行状态点阵，仅承担视觉呈现，屏幕阅读器说明由外部容器提供。 */
export function PixelMatrix({ variant = 'wave' }: { variant?: PixelMatrixVariant }) {
  return (
    <span className={styles.matrix} data-variant={variant} aria-hidden="true">
      {MATRIX_CELLS.map(cell => {
        const phase = variant === 'scan' ? cell.scanPhase : cell.wavePhase
        return (
          <i
            key={cell.index}
            data-center={cell.isCenter || undefined}
            data-cross={cell.isCross || undefined}
            style={{ '--phase': phase } as CSSProperties}
          />
        )
      })}
    </span>
  )
}
