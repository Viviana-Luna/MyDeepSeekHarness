/**
 * renderer 路由表：运行于 Umi 路由装配阶段，声明工作台单页入口。
 * 所有模式、标签与面板切换均在工作台内部完成，不持有运行期资源。
 */

/** 工作台唯一页面路由；单页结构保证文件编辑态、终端与会话草稿跨模式保留。 */
export default [{ path: '/', component: './workspace', layout: false }]
