/**
 * ACP 账号额度查询与缓存：针对支持账号额度命令的外部引擎（当前为内置 Antigravity `agy usage --json`）
 * 以受控子进程拉取分组额度桶（如 5 小时窗口与每周额度），提供 60 秒 TTL 缓存与并发单飞去重。
 * 运行在后台 Runtime；每次查询使用短超时一次性子进程并随 `AbortSignal` 自动中止。
 */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import type {
  AcpAccountQuotaBucket,
  AcpAccountQuotaGroup,
  AcpAccountQuotaSnapshot,
  AcpEngineProfile,
} from '../types.d.ts'
import { isAcpAuthenticationError } from './probe.ts'
import {
  buildSanitizedChildEnv,
  buildWinBatchLaunchArgs,
  resolveAcpExecutable,
} from './process-runner.ts'

const execFileAsync = promisify(execFile)
const QUOTA_COMMAND_TIMEOUT_MS = 10_000
const QUOTA_CACHE_TTL_MS = 60_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

function readOptionalNumber(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

/** 判断指定 ACP 引擎配置是否支持通过官方 CLI 子命令查询账号级额度。 */
export function isAccountQuotaSupportedProfile(
  profile: Pick<AcpEngineProfile, 'builtin' | 'command'>,
): boolean {
  if (profile.builtin === 'antigravity') return true
  // 使用 win32.basename 同时兼容 POSIX `/` 与 Windows `\` 路径分隔符。
  const base = win32.basename(profile.command.trim()).toLowerCase()
  return base === 'agy' || base === 'agy.exe' || base === 'agy.cmd' || base === 'agy.bat'
}

function parseBucketEntry(raw: unknown, index: number): AcpAccountQuotaBucket | null {
  if (!isRecord(raw)) return null
  const name = readOptionalString(raw, 'name', 'label') ?? `窗口 ${String(index + 1)}`
  const id = readOptionalString(raw, 'id') ?? `bucket-${String(index)}`
  const window = readOptionalString(raw, 'window')
  const disabled = raw.disabled === true
  const fraction = readOptionalNumber(raw, 'remaining_fraction', 'remainingFraction')
  const rawPercent = readOptionalNumber(raw, 'remaining_percent', 'remainingPercent')
  let remainingPercent: number | null = null
  if (!disabled) {
    if (rawPercent !== null) {
      remainingPercent = Math.max(0, Math.min(100, Math.round(rawPercent)))
    } else if (fraction !== null) {
      const scaled = fraction <= 1 ? fraction * 100 : fraction
      remainingPercent = Math.max(0, Math.min(100, Math.round(scaled)))
    }
  }
  return {
    id,
    name,
    window,
    remainingPercent,
    resetAt: readOptionalString(raw, 'reset_time', 'resetTime', 'reset_at', 'resetAt'),
    disabled,
    description: readOptionalString(raw, 'description'),
  }
}

/** 解析 `agy usage --json` 标准输出中的模型分组与额度窗口；结构不符时返回 `null`。 */
export function parseAntigravityUsageJson(raw: string): {
  readonly groups: AcpAccountQuotaGroup[]
  readonly description: string | null
  readonly error: string | null
} | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const command = isRecord(parsed.command) ? parsed.command : null
  const data = command && isRecord(command.data) ? command.data : parsed
  const status = readOptionalString(parsed, 'status')
  if (status && status.toUpperCase() !== 'SUCCESS') {
    const errText =
      readOptionalString(parsed, 'error', 'message', 'response') ?? '读取 Antigravity 额度失败'
    return { groups: [], description: null, error: errText }
  }
  const rawGroups = Array.isArray(data.groups) ? data.groups : null
  if (!rawGroups) return null
  const groups: AcpAccountQuotaGroup[] = []
  for (const entry of rawGroups) {
    if (!isRecord(entry)) continue
    const groupName = readOptionalString(entry, 'name')
    if (!groupName) continue
    const rawBuckets = Array.isArray(entry.buckets) ? entry.buckets : []
    const buckets = rawBuckets
      .map((item, index) => parseBucketEntry(item, index))
      .filter((item): item is AcpAccountQuotaBucket => item !== null)
    if (buckets.length === 0) continue
    groups.push({
      name: groupName,
      description: readOptionalString(entry, 'description'),
      buckets,
    })
  }
  return {
    groups,
    description: readOptionalString(data, 'description'),
    error: null,
  }
}

function inferWindowFromBucketName(name: string): string | null {
  const lower = name.toLowerCase()
  if (lower.includes('five hour') || lower.includes('5h') || lower.includes('5-hour')) return '5h'
  if (lower.includes('weekly') || lower.includes('week')) return 'weekly'
  return null
}

/** 兜底解析旧版或纯文本制表符格式的 `agy usage` 输出行。 */
export function parseAntigravityUsageText(raw: string): AcpAccountQuotaGroup[] {
  const byGroup = new Map<string, AcpAccountQuotaBucket[]>()
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\t').map(part => part.trim())
    if (parts.length < 3) continue
    const [groupName, bucketName, rawValue, rawReset] = parts
    if (!groupName || !bucketName || !rawValue) continue
    const disabled = rawValue.toLowerCase() === 'disabled'
    const percentMatch = /^(\d{1,3}(?:\.\d+)?)%$/u.exec(rawValue)
    const remainingPercent =
      !disabled && percentMatch
        ? Math.max(0, Math.min(100, Math.round(Number(percentMatch[1]))))
        : null
    const list = byGroup.get(groupName) ?? []
    list.push({
      id: `${groupName}-${String(list.length)}`.toLowerCase().replace(/[^a-z0-9]+/gu, '-'),
      name: bucketName,
      window: inferWindowFromBucketName(bucketName),
      remainingPercent,
      resetAt: rawReset && rawReset.length > 0 ? rawReset : null,
      disabled,
      description: null,
    })
    byGroup.set(groupName, list)
  }
  return [...byGroup.entries()].map(([name, buckets]) => ({
    name,
    description: null,
    buckets,
  }))
}

async function execQuotaCli(
  executablePath: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const env = buildSanitizedChildEnv()
  const baseOptions = {
    windowsHide: true,
    timeout: QUOTA_COMMAND_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    env,
    ...(signal ? { signal } : {}),
  }
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executablePath)) {
    const comspec = process.env.ComSpec ?? 'cmd.exe'
    return execFileAsync(comspec, buildWinBatchLaunchArgs(executablePath, args), {
      ...baseOptions,
      windowsVerbatimArguments: true,
    })
  }
  return execFileAsync(executablePath, [...args], baseOptions)
}

function formatQuotaFailure(error: unknown): string {
  if (isAcpAuthenticationError(error)) {
    return '尚未登录或登录态已过期，请先完成授权后再刷新额度'
  }
  const stderr =
    isRecord(error) && typeof error.stderr === 'string' ? error.stderr.trim().slice(0, 240) : ''
  if (stderr && isAcpAuthenticationError(stderr)) {
    return '尚未登录或登录态已过期，请先完成授权后再刷新额度'
  }
  if (stderr) return stderr
  return error instanceof Error ? error.message : '读取账号额度失败'
}

/** 调用受控 CLI 子命令拉取单个 ACP 引擎的实时账号额度快照，失败时返回带错误说明的结构化快照。 */
export async function fetchAcpAccountQuota(
  profile: AcpEngineProfile,
  signal?: AbortSignal,
): Promise<AcpAccountQuotaSnapshot> {
  const fetchedAt = Date.now()
  if (!isAccountQuotaSupportedProfile(profile)) {
    return {
      profileId: profile.id,
      supported: false,
      groups: [],
      description: null,
      error: null,
      fetchedAt,
    }
  }
  const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
  if (!executablePath) {
    return {
      profileId: profile.id,
      supported: true,
      groups: [],
      description: null,
      error: '未检测到本机 agy CLI，暂无法读取账号额度',
      fetchedAt,
    }
  }
  try {
    const { stdout } = await execQuotaCli(executablePath, ['usage', '--json'], signal)
    const parsedJson = parseAntigravityUsageJson(stdout)
    if (parsedJson) {
      return {
        profileId: profile.id,
        supported: true,
        groups: parsedJson.groups,
        description: parsedJson.description,
        error: parsedJson.error,
        fetchedAt: Date.now(),
      }
    }
    const fallbackGroups = parseAntigravityUsageText(stdout)
    return {
      profileId: profile.id,
      supported: true,
      groups: fallbackGroups,
      description: null,
      error: fallbackGroups.length > 0 ? null : '额度响应格式无法识别',
      fetchedAt: Date.now(),
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      profileId: profile.id,
      supported: true,
      groups: [],
      description: null,
      error: formatQuotaFailure(error),
      fetchedAt: Date.now(),
    }
  }
}

/** 维护按引擎分组的账号额度 TTL 缓存与并发单飞请求去重。 */
export class AcpAccountQuotaCache {
  private readonly cache = new Map<string, AcpAccountQuotaSnapshot>()
  private readonly inflight = new Map<string, Promise<AcpAccountQuotaSnapshot>>()

  constructor(private readonly ttlMs = QUOTA_CACHE_TTL_MS) {}

  /** 读取当前已缓存的全部指定引擎额度快照副本。 */
  listCached(profileIds: readonly string[]): AcpAccountQuotaSnapshot[] {
    const result: AcpAccountQuotaSnapshot[] = []
    for (const id of profileIds) {
      const item = this.cache.get(id)
      if (item) result.push(structuredClone(item))
    }
    return result
  }

  /** 清除指定引擎的额度缓存（用于登录态变更或配置修改后强制重新拉取）。 */
  invalidate(profileId: string): void {
    this.cache.delete(profileId)
  }

  /** 获取指定引擎的账号额度；未过期且非强制刷新时直接命中缓存，并发调用合并单次 CLI 查询。 */
  async fetch(
    profile: AcpEngineProfile,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<AcpAccountQuotaSnapshot> {
    if (!force) {
      const cached = this.cache.get(profile.id)
      if (cached && cached.error === null && Date.now() - cached.fetchedAt < this.ttlMs) {
        return structuredClone(cached)
      }
    }
    const existing = this.inflight.get(profile.id)
    if (existing) return existing
    const task = fetchAcpAccountQuota(profile, signal)
      .then(snapshot => {
        if (snapshot.supported) this.cache.set(profile.id, snapshot)
        return structuredClone(snapshot)
      })
      .finally(() => {
        if (this.inflight.get(profile.id) === task) this.inflight.delete(profile.id)
      })
    this.inflight.set(profile.id, task)
    return task
  }
}
