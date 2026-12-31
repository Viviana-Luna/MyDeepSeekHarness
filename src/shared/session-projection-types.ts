/**
 * 会话事件、对话视图与执行轨迹投影的共享类型契约。
 *
 * 作为 `src/shared/session-projection.ts` 的领域类型定义模块，在主进程、后台运行时与 renderer 间共用。
 * 本模块仅包含 TypeScript 接口与联合类型，无任何运行时代码或资源。
 */

/** 规范化后的单条会话日志事件结构（按 seq 升序排列）。 */
export interface CanonicalSessionEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  readonly surfaceOp?: unknown
}

/** 用户消息中包含的已上传图片附件引用。 */
export interface ConversationUserImageAttachment {
  readonly attachmentId: string
  readonly name: string
  readonly mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
}

/** 用户提交到会话中的消息条目。 */
export interface ConversationUserMessageItem {
  readonly type: 'user'
  readonly seq: number
  readonly time: number
  readonly turn: number | null
  readonly step: number | null
  readonly text: string
  readonly status: 'settled'
  readonly images?: readonly ConversationUserImageAttachment[]
  readonly fileAttachments?: readonly {
    readonly attachmentId: string
    readonly name: string
    readonly bytes: number
  }[]
}

/** 系统或插件注入上下文条目的结构化呈现形态。 */
export type ConversationContextForm =
  'instructions' | 'catalog' | 'snapshot' | 'notice' | 'relay' | 'recall'

/** 上下文目录（catalog）形态下的单项条目。 */
export interface ConversationContextCatalogEntry {
  readonly name: string
  readonly description: string
}

/** 上下文快照（snapshot）形态下的单个命名分区。 */
export interface ConversationContextSection {
  readonly name: string
  readonly text: string
}

/** 由插件、指令集或引用召回注入到对话流中的上下文条目。 */
export interface ConversationContextItem {
  readonly type: 'context'
  readonly seq: number
  readonly time: number
  readonly turn: number | null
  readonly step: number | null
  readonly text: string
  readonly status: 'settled'
  readonly role: 'inject' | 'recall'
  readonly sourceLabel: string | null
  readonly form: ConversationContextForm | null
  readonly summary: string | null
  readonly paths?: readonly string[]
  readonly entries?: readonly ConversationContextCatalogEntry[]
  readonly sections?: readonly ConversationContextSection[]
}

/** 助手消息的生命周期状态：等待首字、流式生成中、已落盘完成或中断。 */
export type ConversationAssistantStatus = 'waiting' | 'streaming' | 'settled' | 'interrupted'

/** 派生自 `llm/retry` 与 `llm/retry-started` 事件的模型请求自动重试状态。 */
export interface ConversationRetryState {
  readonly retryId: string
  readonly attempt: number
  readonly maxAttempts?: number
  readonly nextAt: number
  readonly started: boolean
  readonly message: string
}

/** 助手消息内部保留原始顺序与块索引的正文或推理内容块。 */
export interface ConversationAssistantContentBlock {
  readonly type: 'text' | 'reasoning'
  readonly index: number
  readonly text: string
  readonly complete: boolean
}

/** 助手消息内联或由当轮工具交付的轻量图片引用。 */
export interface ConversationAssistantImage {
  readonly attachmentId?: string
  readonly filePath?: string
  readonly name: string
  readonly mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
}

/** 面向对话流渲染的助手回复条目（合并流式分片、推理块、重试态与交付附件）。 */
export interface ConversationAssistantMessageItem {
  readonly type: 'assistant'
  readonly seq: number
  /** 同一回复最近消费的事件序号，供滚动跟随与文件引用匹配使用而不改变行键。 */
  readonly latestSeq: number
  readonly time: number
  readonly turn: number | null
  readonly step: number | null
  readonly text: string
  readonly status: ConversationAssistantStatus
  /** 当前步骤的恢复重试态；收到新输出或步骤结束后清除。 */
  readonly retry?: ConversationRetryState
  /** 已落盘助手消息的稳定标识，仅用于 Host 公开反馈接口。 */
  readonly messageId?: string
  /** 含 reasoning 时保留全部文本与推理块顺序，供对话视图分区渲染。 */
  readonly blocks?: readonly ConversationAssistantContentBlock[]
  /** 助手正文附带或当轮工具产出的图片引用（支持无正文纯图回复）。 */
  readonly images?: readonly ConversationAssistantImage[]
  /** 当前回复之前本轮实际修改成功或显式交付的文件路径列表。 */
  readonly files?: readonly string[]
}

/** 对话流中的用户或助手消息联合类型。 */
export type ConversationMessageItem = ConversationUserMessageItem | ConversationAssistantMessageItem

/** 工具调用条目的执行状态。 */
export type ConversationToolStatus = 'running' | 'settled' | 'error' | 'interrupted'

/** 配对 `tool/call` 与 `tool/result` 后的对话工具执行条目。 */
export interface ConversationToolItem {
  readonly type: 'tool'
  readonly seq: number
  readonly latestSeq: number
  readonly time: number
  readonly endTime: number | null
  readonly turn: number | null
  readonly callId: string | null
  readonly name: string | null
  readonly summary: string
  readonly argumentsText: string | null
  readonly resultText: string | null
  readonly status: ConversationToolStatus
  readonly isError: boolean
}

/** 合并开始与结束事件的斜杠命令或自动上下文压缩条目。 */
export interface ConversationCommandItem {
  readonly type: 'command'
  readonly commandId: string
  readonly name: string | null
  readonly seq: number
  readonly latestSeq: number
  readonly time: number
  readonly turn: number | null
  readonly status: 'running' | 'success' | 'error'
  readonly summary: string | null
  readonly details: string | null
}

/** 归属于某一轮的常驻错误或警告提示行（如运行失败、达到输出上限或自动压缩失败）。 */
export interface ConversationNoticeItem {
  readonly type: 'error' | 'warning'
  readonly seq: number
  readonly time: number
  readonly turn: number | null
  readonly message: string
  readonly code?: string
}

/** 对话视图投影输出的全部条目联合类型。 */
export type ConversationProjectionItem =
  | ConversationMessageItem
  | ConversationContextItem
  | ConversationToolItem
  | ConversationCommandItem
  | ConversationNoticeItem

/** 对话投影的外部运行态选项。 */
export interface ConversationProjectionOptions {
  /** 来自 Host 状态流的权威运行标记，决定等待项与活跃流式回复的展示状态。 */
  readonly running?: boolean
}

/** 轨迹视图中的用户输入条目。 */
export interface TrajectoryInputEntry {
  readonly kind: 'input'
  readonly seq: number
  readonly time: number
  readonly text: string
}

/** 轨迹视图中的模型输出条目。 */
export interface TrajectoryModelEntry {
  readonly kind: 'model'
  readonly seq: number
  readonly time: number
  readonly text: string
}

/** 轨迹视图中配对入参、结果与耗时的工具调用条目。 */
export interface TrajectoryToolEntry {
  readonly kind: 'tool'
  readonly seq: number
  readonly time: number
  readonly callId: string | null
  readonly name: string | null
  readonly summary: string
  readonly argumentsText: string | null
  readonly resultSummary: string | null
  readonly resultText: string | null
  readonly endTime: number | null
  readonly duration: number | null
  readonly isError: boolean
}

/** 单个执行轮次内的轨迹明细项联合类型。 */
export type TrajectoryEntry = TrajectoryInputEntry | TrajectoryModelEntry | TrajectoryToolEntry

/** 按 turn 分组的完整会话执行轨迹。 */
export interface TrajectoryTurn {
  readonly turn: number
  readonly startTime: number | null
  readonly endTime: number | null
  readonly duration: number | null
  readonly calls: number
  readonly entries: readonly TrajectoryEntry[]
}
