/**
 * SSH 连接「Agent 权限」配置标签页：运行在 renderer，提供模型开放开关、三档权限、
 * sudo 提权控制与 POSIX 目录白名单编辑。纯受控表单组件，不接触凭据密文或 SSH 通道。
 */
import { Alert, Button, Input } from 'antd'
import { Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { SettingsSwitch } from '../settings/SettingsPrimitives.tsx'
import type {
  SshAgentAccess,
  SshAgentAccessMode,
} from '../../../../../packages/connections/ssh/types.d.ts'

const MAX_ALLOWED_PATHS = 50
const MAX_PATH_LENGTH = 512

interface SshTierDescriptor {
  readonly mode: SshAgentAccessMode
  readonly label: string
  readonly short: string
  readonly description: string
}

const SSH_TIER_SPECS: readonly SshTierDescriptor[] = [
  {
    mode: 'readonly',
    label: '只读',
    short: '只读',
    description: '允许浏览目录、读取文本与只读巡检命令，禁止写入和变更。',
  },
  {
    mode: 'standard',
    label: '常规运维',
    short: '运维',
    description: '允许编辑远端文件与常见运维命令，非只读操作需经确认卡批准。',
  },
  {
    mode: 'full',
    label: '完整访问',
    short: '完整',
    description: '允许系统级管理命令；高危操作、删除与 sudo 仍强制每次单次确认。',
  },
]

function findTierSpec(mode: SshAgentAccessMode): SshTierDescriptor {
  return SSH_TIER_SPECS.find(item => item.mode === mode) ?? SSH_TIER_SPECS[0]!
}

function containsControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

function normalizePosixPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length > 1 && trimmed.endsWith('/')) return trimmed.slice(0, -1)
  return trimmed
}

/** 生成默认 SSH 模型访问策略：默认关闭，开启后默认只读且禁止 sudo。 */
export function createDefaultSshAgentAccess(): SshAgentAccess {
  return {
    enabled: false,
    mode: 'readonly',
    allowSudo: false,
    allowedPaths: [],
  }
}

/** 深拷贝已有 SSH 模型访问策略；旧记录缺失该字段时回退为默认关闭策略。 */
export function cloneSshAgentAccess(source?: SshAgentAccess): SshAgentAccess {
  if (!source) return createDefaultSshAgentAccess()
  return {
    enabled: source.enabled,
    mode: source.mode,
    allowSudo: source.allowSudo,
    allowedPaths: [...source.allowedPaths],
  }
}

/** 保存前校验路径白名单格式、长度与重复项，合法时返回 null，否则返回中文错误提示。 */
export function validateSshAgentAccessDraft(access: SshAgentAccess): string | null {
  if (access.allowedPaths.length > MAX_ALLOWED_PATHS) {
    return `允许访问路径最多配置 ${MAX_ALLOWED_PATHS} 条`
  }
  const seen = new Set<string>()
  for (let index = 0; index < access.allowedPaths.length; index += 1) {
    const rawPath = access.allowedPaths[index] ?? ''
    const trimmed = rawPath.trim()
    const rowNumber = index + 1
    if (!trimmed) return `第 ${rowNumber} 条允许访问路径不能为空`
    if (!trimmed.startsWith('/')) {
      return `第 ${rowNumber} 条路径「${trimmed}」必须是以 / 开头的 POSIX 绝对路径`
    }
    if (trimmed.length > MAX_PATH_LENGTH || containsControlChars(trimmed)) {
      return `第 ${rowNumber} 条路径格式无效或超过 ${MAX_PATH_LENGTH} 字符上限`
    }
    const normalized = normalizePosixPath(trimmed)
    if (seen.has(normalized)) return `允许访问路径存在重复项：${normalized}`
    seen.add(normalized)
  }
  return null
}

/** 规范化路径白名单中的前后空白与尾部斜杠，用于保存请求提交。 */
export function sanitizeSshAgentAccess(access: SshAgentAccess): SshAgentAccess {
  return {
    enabled: access.enabled,
    mode: access.mode,
    allowSudo: access.allowSudo,
    allowedPaths: access.allowedPaths.map(normalizePosixPath),
  }
}

/** 生成悬停提示与标题摘要用的完整 SSH 模型权限描述文本。 */
export function formatSshAgentAccessSummary(access?: SshAgentAccess): string {
  if (!access?.enabled) return '模型访问已关闭'
  const tier = findTierSpec(access.mode)
  const segments = [`模型已开放`, tier.label]
  if (access.allowSudo) segments.push('允许 sudo')
  if (access.allowedPaths.length > 0) {
    segments.push(`路径限制 ${access.allowedPaths.length} 条`)
  }
  return segments.join(' · ')
}

/** 生成主机卡片与终端头部使用的紧凑模型权限徽标；未开放时返回 null。 */
export function formatSshAgentBadge(access?: SshAgentAccess): string | null {
  if (!access?.enabled) return null
  return `AI · ${findTierSpec(access.mode).short}`
}

/** 「Agent 权限」标签页组件的参数契约。 */
export interface SshAgentAccessTabProps {
  value: SshAgentAccess
  fingerprint: string | null
  onChange(next: SshAgentAccess): void
}

function AllowedPathList({
  paths,
  onAdd,
  onUpdate,
  onRemove,
}: {
  paths: readonly string[]
  onAdd(): void
  onUpdate(index: number, nextPath: string): void
  onRemove(index: number): void
}) {
  return (
    <section className="database-agent-section" aria-label="允许访问路径">
      <div className="database-agent-section-head">
        <div>
          <strong>
            允许访问路径（{paths.length}/{MAX_ALLOWED_PATHS}）
          </strong>
          <p className="database-agent-hint">
            限制 SFTP 文件浏览、读写与命令工作目录的远端绝对路径（如
            /srv/app）。留空则沿用登录用户自身权限。
          </p>
        </div>
        <Button
          size="small"
          icon={<Plus size={14} />}
          disabled={paths.length >= MAX_ALLOWED_PATHS}
          onClick={onAdd}
        >
          添加路径
        </Button>
      </div>
      {paths.length === 0 ? (
        <div className="database-agent-empty">
          未配置路径白名单，遵循该 SSH 账号的系统目录权限。
        </div>
      ) : (
        <div className="database-agent-rule-list">
          {paths.map((pathValue, index) => (
            <div
              key={index}
              className="ssh-agent-path-row"
              role="group"
              aria-label={`允许路径 ${index + 1}`}
            >
              <Input
                size="small"
                value={pathValue}
                maxLength={MAX_PATH_LENGTH}
                placeholder="/srv/app"
                aria-label={`允许访问路径 ${index + 1}`}
                spellCheck={false}
                onChange={event => onUpdate(index, event.target.value)}
              />
              <Button
                size="small"
                type="text"
                danger
                aria-label={`删除允许路径 ${index + 1}`}
                icon={<Trash2 size={14} />}
                onClick={() => onRemove(index)}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** 渲染 SSH 连接的模型访问权限档位、sudo 开关与远端目录白名单编辑器。 */
export function SshAgentAccessTab({ value, fingerprint, onChange }: SshAgentAccessTabProps) {
  const handleAddPath = () => {
    if (value.allowedPaths.length >= MAX_ALLOWED_PATHS) return
    onChange({ ...value, allowedPaths: [...value.allowedPaths, ''] })
  }

  const handleUpdatePath = (index: number, nextPath: string) => {
    const nextPaths = value.allowedPaths.map((item, position) =>
      position === index ? nextPath : item,
    )
    onChange({ ...value, allowedPaths: nextPaths })
  }

  const handleRemovePath = (index: number) => {
    const nextPaths = value.allowedPaths.filter((_, position) => position !== index)
    onChange({ ...value, allowedPaths: nextPaths })
  }

  return (
    <div className="database-agent-tab ssh-agent-tab">
      <div className="database-agent-switch-row">
        <div>
          <div className="database-agent-title">
            <ShieldCheck size={15} aria-hidden="true" />
            <span>向模型开放此连接</span>
          </div>
          <p className="database-agent-hint">
            关闭后模型不会发现或访问该主机。开启后，纯只读巡检自动放行，写入文件与变更命令均会弹出确认卡。
          </p>
        </div>
        <SettingsSwitch
          aria-label="向模型开放此连接"
          checked={value.enabled}
          onChange={enabled => onChange({ ...value, enabled })}
        />
      </div>

      {value.enabled && !fingerprint && (
        <Alert
          type="warning"
          showIcon
          title="尚未确认主机指纹"
          description="保存后请先手动测试或打开一次终端以核对 SSH 主机指纹；完成指纹信任后模型才能接入该主机。"
        />
      )}

      {value.enabled && (
        <>
          <section className="database-agent-section" aria-label="SSH Agent 权限档位">
            <div className="database-agent-section-head">
              <div>
                <strong>连接权限档位</strong>
                <p className="database-agent-hint">
                  档位决定默认操作范围；超出档位时模型只能经确认卡申请临时提权，毁灭性系统破坏命令始终硬拦截。
                </p>
              </div>
            </div>
            <div className="database-agent-mode-grid" role="group" aria-label="SSH Agent 权限档位">
              {SSH_TIER_SPECS.map(tier => (
                <button
                  key={tier.mode}
                  type="button"
                  aria-pressed={value.mode === tier.mode}
                  data-ssh-agent-mode={tier.mode}
                  className="database-agent-mode"
                  onClick={() => onChange({ ...value, mode: tier.mode })}
                >
                  <strong>{tier.label}</strong>
                  <span>{tier.description}</span>
                </button>
              ))}
            </div>
            {value.mode === 'full' && (
              <p className="database-agent-warning">
                完整访问允许模型申请执行防火墙、账号或系统级管理命令，建议为 Agent
                配置最小权限专用账号。
              </p>
            )}
          </section>

          <div className="database-agent-switch-row">
            <div>
              <div className="database-agent-title">
                <span>允许 sudo 提权命令</span>
              </div>
              <p className="database-agent-hint">
                默认关闭。即使开启，每条包含 sudo 的命令也强制单次人工确认，不会记住会话放行。
              </p>
            </div>
            <SettingsSwitch
              aria-label="允许 sudo 提权命令"
              checked={value.allowSudo}
              onChange={allowSudo => onChange({ ...value, allowSudo })}
            />
          </div>

          <AllowedPathList
            paths={value.allowedPaths}
            onAdd={handleAddPath}
            onUpdate={handleUpdatePath}
            onRemove={handleRemovePath}
          />
        </>
      )}
    </div>
  )
}
