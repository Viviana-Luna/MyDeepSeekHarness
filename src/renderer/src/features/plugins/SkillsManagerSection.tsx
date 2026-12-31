/**
 * 宿主级 Skills 管理主区组件：默认以全宽列表呈现全部项目/用户/内置技能的摘要与启停开关，
 * 点击「查看详情」进入独立文档详情页（支持 Markdown 渲染预览与原始 `SKILL.md` 切换、目录定位），
 * 并支持来源筛选、关键词搜索与本地文件夹导入。
 * 运行在 renderer；仅通过主进程白名单动作 `mydshSkills.*` 读写受管目录，不依赖活动会话。
 */
import {
  ArrowLeft,
  BookOpen,
  Code2,
  ExternalLink,
  Eye,
  FileText,
  FolderPlus,
  LoaderCircle,
  RefreshCw,
  Search,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
} from '../../../../shared/skills-mcp.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import {
  SettingsButton,
  SettingsInput,
  SettingsSwitch,
  SettingsTabs,
  type SettingsTabOption,
} from '../settings/SettingsPrimitives.tsx'

type SkillSourceFilter = 'all' | 'project' | 'user' | 'bundled'
type SkillDocumentMode = 'rendered' | 'raw'

const REMARK_PLUGINS = [remarkGfm]
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u

const SKILL_DOC_MODE_OPTIONS: readonly SettingsTabOption<SkillDocumentMode>[] = [
  { value: 'rendered', label: '渲染预览', icon: <Eye size={12} aria-hidden="true" /> },
  { value: 'raw', label: '原始文档', icon: <Code2 size={12} aria-hidden="true" /> },
]

/** Skills 管理主区组件属性。 */
export interface SkillsManagerSectionProps {
  /** 当前激活的代码项目根目录；缺省时仅扫描用户与内置 Skills。 */
  readonly projectCwd?: string | null
}

function matchesSourceFilter(entry: ManagedSkillEntry, filter: SkillSourceFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'project') {
    return entry.source === 'project-dsh' || entry.source === 'project-agents'
  }
  if (filter === 'user') {
    return (
      entry.source === 'user-dsh' || entry.source === 'user-agents' || entry.source === 'custom'
    )
  }
  return entry.source === 'bundled'
}

function stripSkillFrontmatter(content: string): string {
  const match = FRONTMATTER_RE.exec(content)
  return match ? content.slice(match[0].length).trimStart() : content
}

function SkillDetailView({
  entry,
  detail,
  loading,
  error,
  toggling,
  onBack,
  onToggle,
  onReveal,
}: {
  readonly entry: ManagedSkillEntry
  readonly detail: ManagedSkillDetail | null
  readonly loading: boolean
  readonly error: string | null
  readonly toggling: string | null
  readonly onBack: () => void
  readonly onToggle: (entry: ManagedSkillEntry, enabled: boolean) => void
  readonly onReveal: (path: string) => void
}) {
  const [docMode, setDocMode] = useState<SkillDocumentMode>('rendered')
  const renderedMarkdown = useMemo(() => {
    if (!detail) return ''
    return stripSkillFrontmatter(detail.content)
  }, [detail])

  useEffect(() => {
    setDocMode('rendered')
  }, [entry.key])

  return (
    <div className="skills-manager__detail" aria-label={`Skill 详情：${entry.name}`}>
      <header className="plugin-manager__header">
        <div>
          <button type="button" className="plugin-manager__back" onClick={onBack}>
            <ArrowLeft size={15} aria-hidden="true" />
            返回 Skills 列表
          </button>
          <h2>{entry.name}</h2>
          <p>{entry.description}</p>
          <div className="skills-manager__badges">
            <span className="skills-manager__badge">{entry.sourceLabel}</span>
            {entry.overriddenBy && (
              <span className="skills-manager__badge skills-manager__badge--warn">
                已被 {entry.overriddenBy} 覆盖
              </span>
            )}
            {entry.modelInvocable && <span className="skills-manager__badge">模型可见</span>}
            {entry.userInvocable && <span className="skills-manager__badge">/ 命令可见</span>}
          </div>
        </div>
        <div className="skills-manager__detail-actions">
          <label className="skills-manager__detail-switch">
            <span>{entry.enabled ? '已启用' : '已停用'}</span>
            <SettingsSwitch
              checked={entry.enabled}
              aria-label={`启用 Skill ${entry.name}`}
              disabled={toggling !== null}
              onChange={checked => {
                onToggle(entry, checked)
              }}
            />
          </label>
          {entry.path && (
            <SettingsButton
              variant="subtle"
              icon={<ExternalLink size={13} aria-hidden="true" />}
              onClick={() => {
                if (entry.path) onReveal(entry.path)
              }}
            >
              打开目录
            </SettingsButton>
          )}
        </div>
      </header>

      {entry.path && (
        <div className="skills-manager__path-bar">
          <span>来源路径</span>
          <code>{entry.path}</code>
        </div>
      )}

      <section className="skills-manager__doc-card" aria-label="SKILL.md 文档">
        <div className="skills-manager__doc-head">
          <span className="skills-manager__doc-title">
            <FileText size={14} aria-hidden="true" />
            SKILL.md 文档说明
          </span>
          <SettingsTabs<SkillDocumentMode>
            aria-label="文档展示方式"
            value={docMode}
            onValueChange={setDocMode}
            options={SKILL_DOC_MODE_OPTIONS}
          />
        </div>

        {loading && (
          <p className="plugin-manager__hint skills-manager__doc-state">
            <LoaderCircle size={14} className="spin" aria-hidden="true" /> 正在读取 SKILL.md…
          </p>
        )}
        {error && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}
        {!loading && !error && detail && docMode === 'rendered' && (
          <div className="skills-manager__rendered" aria-label="SKILL.md 渲染正文">
            <Markdown remarkPlugins={REMARK_PLUGINS} skipHtml>
              {renderedMarkdown || detail.content}
            </Markdown>
          </div>
        )}
        {!loading && !error && detail && docMode === 'raw' && (
          <pre className="skills-manager__markdown" aria-label="SKILL.md 原始正文">
            {detail.content}
          </pre>
        )}
      </section>
    </div>
  )
}

function SkillsList({
  visibleSkills,
  loading,
  search,
  toggling,
  onOpenDetail,
  onToggle,
}: {
  readonly visibleSkills: readonly ManagedSkillEntry[]
  readonly loading: boolean
  readonly search: string
  readonly toggling: string | null
  readonly onOpenDetail: (key: string) => void
  readonly onToggle: (entry: ManagedSkillEntry, enabled: boolean) => void
}) {
  return (
    <div className="skills-manager__list" role="list" aria-label="Skills 列表">
      {visibleSkills.map(entry => (
        <div key={entry.key} role="listitem" className="skills-manager__item">
          <span className="skills-manager__item-icon" aria-hidden="true">
            <BookOpen size={17} />
          </span>
          <div className="skills-manager__item-main">
            <div className="skills-manager__item-head">
              <strong>{entry.name}</strong>
              <span className="skills-manager__badge">{entry.sourceLabel}</span>
              {entry.overriddenBy && (
                <span className="skills-manager__badge skills-manager__badge--warn">被覆盖</span>
              )}
              {entry.modelInvocable && <span className="skills-manager__badge">模型可见</span>}
              {entry.userInvocable && <span className="skills-manager__badge">/ 命令可见</span>}
            </div>
            <p className="skills-manager__item-desc" title={entry.description}>
              {entry.description}
            </p>
          </div>
          <div className="skills-manager__item-actions">
            <SettingsButton
              variant="subtle"
              data-skill-detail-key={entry.key}
              icon={<Eye size={13} aria-hidden="true" />}
              title={`查看 ${entry.name} 的完整说明与来源路径`}
              onClick={() => {
                onOpenDetail(entry.key)
              }}
            >
              查看详情
            </SettingsButton>
            <SettingsSwitch
              checked={entry.enabled}
              aria-label={`启用 Skill ${entry.name}`}
              disabled={toggling !== null}
              onChange={checked => {
                onToggle(entry, checked)
              }}
            />
          </div>
        </div>
      ))}
      {!loading && visibleSkills.length === 0 && (
        <p className="plugin-manager__hint">
          {search ? '没有匹配的 Skill。' : '当前筛选范围暂无可用 Skill。'}
        </p>
      )}
    </div>
  )
}

function useSkillsManagerState(projectCwd: string | null) {
  const [skills, setSkills] = useState<readonly ManagedSkillEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [toggling, setToggling] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [viewingKey, setViewingKey] = useState<string | null>(null)
  const [detail, setDetail] = useState<ManagedSkillDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const mounted = useRef(true)
  const loadGenRef = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const loadSkills = useCallback(async () => {
    const gen = ++loadGenRef.current
    setLoading(true)
    setError(null)
    try {
      const payload = projectCwd ? { projectCwd } : {}
      const result = (await getDesktopBridge().host.call(
        'mydshSkills.list',
        payload,
      )) as ManagedSkillListResult
      if (!mounted.current || gen !== loadGenRef.current) return
      const next = Array.isArray(result?.skills) ? result.skills : []
      setSkills(next)
      setViewingKey(prev => (prev && next.some(item => item.key === prev) ? prev : null))
    } catch (err) {
      if (mounted.current && gen === loadGenRef.current) {
        setError(err instanceof Error ? err.message : '读取 Skills 列表失败')
      }
    } finally {
      if (mounted.current && gen === loadGenRef.current) setLoading(false)
    }
  }, [projectCwd])

  useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  const viewingEntry = useMemo(
    () => (viewingKey ? (skills.find(item => item.key === viewingKey) ?? null) : null),
    [skills, viewingKey],
  )

  useEffect(() => {
    const targetPath = viewingEntry?.path
    if (!targetPath) {
      setDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError(null)
    void (async () => {
      try {
        const result = (await getDesktopBridge().host.call('mydshSkills.read', {
          path: targetPath,
          ...(projectCwd ? { projectCwd } : {}),
        })) as ManagedSkillDetail
        if (!cancelled && mounted.current) setDetail(result)
      } catch (err) {
        if (!cancelled && mounted.current) {
          setDetail(null)
          setDetailError(err instanceof Error ? err.message : '无法读取 Skill 文档')
        }
      } finally {
        if (!cancelled && mounted.current) setDetailLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectCwd, viewingEntry?.path])

  const handleToggle = async (entry: ManagedSkillEntry, enabled: boolean) => {
    setToggling(entry.name)
    setError(null)
    try {
      await getDesktopBridge().host.call('mydshSkills.setEnabled', { name: entry.name, enabled })
      if (!mounted.current) return
      setSkills(prev => prev.map(item => (item.name === entry.name ? { ...item, enabled } : item)))
      setNotice(enabled ? `已启用 Skill「${entry.name}」` : `已停用 Skill「${entry.name}」`)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '切换 Skill 状态失败')
    } finally {
      if (mounted.current) setToggling(null)
    }
  }

  const handleImport = async () => {
    setImporting(true)
    setError(null)
    try {
      const picked = await getDesktopBridge().host.call('mydshSkills.chooseFolder', {})
      if (typeof picked !== 'string' || !picked) return
      const imported = (await getDesktopBridge().host.call('mydshSkills.importFolder', {
        path: picked,
      })) as ManagedSkillEntry
      if (!mounted.current) return
      setNotice(`已导入本地 Skill「${imported.name}」`)
      await loadSkills()
      setViewingKey(imported.key)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '导入本地 Skill 失败')
    } finally {
      if (mounted.current) setImporting(false)
    }
  }

  const handleReveal = (targetPath: string) => {
    void getDesktopBridge()
      .host.call('mydshSkills.revealDirectory', {
        path: targetPath,
        ...(projectCwd ? { projectCwd } : {}),
      })
      .catch(err => {
        if (mounted.current) setError(err instanceof Error ? err.message : '无法打开 Skill 目录')
      })
  }

  return {
    skills,
    loading,
    importing,
    toggling,
    error,
    notice,
    viewingKey,
    setViewingKey,
    viewingEntry,
    detail,
    detailLoading,
    detailError,
    loadSkills,
    handleToggle,
    handleImport,
    handleReveal,
  }
}

/** 宿主级 Skills 管理分区：列表展示全层级 Skills 与实时启停，点击「查看详情」进入独立文档详情页。 */
export function SkillsManagerSection({ projectCwd = null }: SkillsManagerSectionProps) {
  const state = useSkillsManagerState(projectCwd)
  const [search, setSearch] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>('all')
  const containerRef = useRef<HTMLDivElement>(null)
  const previousViewingKey = useRef<string | null>(null)

  useEffect(() => {
    const scroller = containerRef.current?.closest('.plugin-manager--standalone')
    if (state.viewingKey) {
      scroller?.scrollTo?.(0, 0)
      containerRef.current?.querySelector<HTMLElement>('.plugin-manager__back')?.focus()
    } else if (previousViewingKey.current) {
      const targetKey = previousViewingKey.current
      const buttons = containerRef.current?.querySelectorAll<HTMLElement>('[data-skill-detail-key]')
      Array.from(buttons ?? [])
        .find(element => element.dataset.skillDetailKey === targetKey)
        ?.focus()
    }
    previousViewingKey.current = state.viewingKey
  }, [state.viewingKey])

  const visibleSkills = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return state.skills.filter(item => {
      if (!matchesSourceFilter(item, sourceFilter)) return false
      if (!query) return true
      return `${item.name} ${item.description} ${item.sourceLabel}`
        .toLocaleLowerCase()
        .includes(query)
    })
  }, [search, sourceFilter, state.skills])

  return (
    <div ref={containerRef} className="skills-manager" aria-label="Skills 管理面板">
      {state.viewingEntry ? (
        <>
          {state.error && (
            <p className="settings-inline-error" role="alert">
              {state.error}
            </p>
          )}
          <span className="visually-hidden" role="status">
            {state.notice}
          </span>
          <SkillDetailView
            entry={state.viewingEntry}
            detail={state.detail}
            loading={state.detailLoading}
            error={state.detailError}
            toggling={state.toggling}
            onBack={() => {
              state.setViewingKey(null)
            }}
            onToggle={(entry, checked) => {
              void state.handleToggle(entry, checked)
            }}
            onReveal={state.handleReveal}
          />
        </>
      ) : (
        <>
          <header className="plugin-manager__header">
            <div>
              <h2>Skills 技能管理</h2>
              <p>
                统一查看项目、用户与内置技能的发现优先级、启用状态与完整说明，无需先开启会话即可管理。
              </p>
            </div>
            <div className="plugin-manager__actions">
              <SettingsButton
                variant="ghost"
                aria-label="刷新 Skills"
                title="刷新 Skills"
                disabled={state.loading || state.importing}
                icon={<RefreshCw size={15} className={state.loading ? 'spin' : undefined} />}
                onClick={() => {
                  void state.loadSkills()
                }}
              />
              <SettingsButton
                variant="subtle"
                icon={<FolderPlus size={14} aria-hidden="true" />}
                loading={state.importing}
                onClick={() => {
                  void state.handleImport()
                }}
              >
                导入本地 Skill
              </SettingsButton>
            </div>
          </header>

          {state.error && (
            <p className="settings-inline-error" role="alert">
              {state.error}
            </p>
          )}
          <span className="visually-hidden" role="status">
            {state.notice}
          </span>

          <div className="plugin-manager__toolbar">
            <div className="plugin-manager__search-wrap">
              <SettingsInput
                type="search"
                aria-label="搜索 Skills"
                placeholder="搜索 Skill 名称或说明"
                clearable
                start={<Search size={14} aria-hidden="true" />}
                value={search}
                onValueChange={setSearch}
              />
            </div>
            <SettingsTabs<SkillSourceFilter>
              aria-label="Skills 来源筛选"
              className="plugin-manager__filters"
              value={sourceFilter}
              onValueChange={setSourceFilter}
              options={[
                { value: 'all', label: `全部 (${state.skills.length})` },
                { value: 'project', label: '项目' },
                { value: 'user', label: '用户' },
                { value: 'bundled', label: '内置' },
              ]}
            />
          </div>

          <SkillsList
            visibleSkills={visibleSkills}
            loading={state.loading}
            search={search}
            toggling={state.toggling}
            onOpenDetail={state.setViewingKey}
            onToggle={(entry, checked) => {
              void state.handleToggle(entry, checked)
            }}
          />
        </>
      )}
    </div>
  )
}
