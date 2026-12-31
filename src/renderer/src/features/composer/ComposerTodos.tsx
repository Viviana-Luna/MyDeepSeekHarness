/**
 * 输入区上方的本轮待办折叠卡片：展示当前会话任务进度并支持按需展开明细。
 * 运行在 renderer；仅维护本地展开态，不持有外部订阅或定时器。
 */
import { ChevronDown, CircleCheck, CircleDashed, ListTodo, LoaderCircle } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { hubTodoProgress, type HubTodo } from '../../domain/session-hub.ts'

function renderTodoStatusIcon(status: HubTodo['status']): ReactNode {
  if (status === 'completed') return <CircleCheck size={14} aria-hidden="true" />
  if (status === 'in_progress') {
    return <LoaderCircle size={14} className="spin" aria-hidden="true" />
  }
  return <CircleDashed size={14} aria-hidden="true" />
}

function todoStatusAnnouncement(status: HubTodo['status']): string {
  if (status === 'completed') return '已完成：'
  if (status === 'in_progress') return '进行中：'
  return '待处理：'
}

/** 固定展示在输入框上方的本轮待办清单，空清单时自动隐藏不占位。 */
export function ComposerTodos({ todos }: { todos: readonly HubTodo[] }) {
  const [expanded, setExpanded] = useState(false)
  const listId = useId()

  if (todos.length === 0) return null

  const progressText = hubTodoProgress(todos)
  return (
    <section className="todo-card" aria-label="本轮待办">
      <div className="todo-card__body">
        <button
          type="button"
          className="todo-card__toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => {
            setExpanded(current => !current)
          }}
        >
          <ListTodo size={14} aria-hidden="true" />
          <strong>本轮待办</strong>
          <span title={progressText}>{progressText}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {expanded && (
          <ul id={listId} className="todo-card__list" aria-label="任务清单" tabIndex={0}>
            {todos.map((todo, index) => (
              <li key={`${String(index)}-${todo.content}`} data-status={todo.status}>
                {renderTodoStatusIcon(todo.status)}
                <span className="visually-hidden">{todoStatusAnnouncement(todo.status)}</span>
                <span className="todo-card__content" title={todo.content}>
                  {todo.content}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
