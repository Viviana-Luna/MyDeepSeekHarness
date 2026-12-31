/**
 * 会话事件规范化、对话视图与执行轨迹投影的公共入口。
 *
 * 在主进程、后台运行时与 renderer 间统一暴露全部会话投影类型与函数契约；
 * 具体实现按职责拆分至同目录的类型、事件归一化、字段解析、对话投影与轨迹投影子模块。
 * 本模块仅做公共契约汇聚与转发，不持有运行时资源。
 */
export { normalizeSessionEvents } from './session-event-normalizer.ts'
export { projectConversation } from './session-conversation-projector.ts'
export { projectTrajectory } from './session-trajectory-projector.ts'
export type {
  CanonicalSessionEvent,
  ConversationAssistantContentBlock,
  ConversationAssistantImage,
  ConversationAssistantMessageItem,
  ConversationAssistantStatus,
  ConversationCommandItem,
  ConversationContextCatalogEntry,
  ConversationContextForm,
  ConversationContextItem,
  ConversationContextSection,
  ConversationMessageItem,
  ConversationNoticeItem,
  ConversationProjectionItem,
  ConversationProjectionOptions,
  ConversationRetryState,
  ConversationToolItem,
  ConversationToolStatus,
  ConversationUserImageAttachment,
  ConversationUserMessageItem,
  TrajectoryEntry,
  TrajectoryInputEntry,
  TrajectoryModelEntry,
  TrajectoryToolEntry,
  TrajectoryTurn,
} from './session-projection-types.ts'
