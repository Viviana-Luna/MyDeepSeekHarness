/**
 * MyDSH 左上角工作台菜单的原创品牌线条标识：以极简对称鲸尾与柔和海浪勾勒深海意象，
 * 完全独立绘制且与第三方商标剪影无关，在 15px–17px 小尺寸玻璃圆钮内保持清晰锐利。
 * 运行在 renderer；纯展示 SVG 组件，不持有状态或外部资源。
 */

/** 原创鲸尾与海浪线条图标属性。 */
export interface BrandMarkIconProps {
  /** 附加样式类名，供宿主按钮控制渲染尺寸与过渡。 */
  readonly className?: string | undefined
}

/** 渲染 24×24 坐标系的原创极简鲸尾与海浪纯线条图标，辅助名称由外层按钮提供。 */
export function BrandMarkIcon({ className }: BrandMarkIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-brand-mark="whale-tail"
      className={className}
    >
      <path d="M10.1 14.9C9.9 12 7.5 11 4.2 7c3.4-1.2 6.4.2 7.8 3 1.4-2.8 4.4-4.2 7.8-3-3.3 4-5.7 5-5.9 7.9" />
      <path d="M3.8 17.4c2.4-1.6 4.4-1.6 6.4-.2 1.1.8 2.5.8 3.6 0 2-1.4 4-1.4 6.4.2" />
    </svg>
  )
}
