/**
 * 玻璃光学呼吸微珠：以自然光晕弥散与通透微透镜层次替代高对比像素点阵，
 * 专用于对话底部加载提示胶囊，与上方工具和思考行的机械点阵动效拉开主次。
 * 运行在 renderer；纯展示组件，不持有状态或外部资源。
 */
import styles from './OpticalPulse.module.css'

/** 光学微珠的色温语气：默认中性清透雾蓝，等待确认时柔和过渡为暖琥珀微光。 */
export type OpticalPulseTone = 'neutral' | 'warning'

/** 渲染 14×14px 温和光学呼吸微透镜，辅助文案由外层状态容器提供。 */
export function OpticalPulse({ tone = 'neutral' }: { readonly tone?: OpticalPulseTone }) {
  return (
    <span className={styles.pulse} data-optical-pulse="true" data-tone={tone} aria-hidden="true">
      <span className={styles.halo} />
      <span className={styles.lens} />
      <span className={styles.core} />
    </span>
  )
}
