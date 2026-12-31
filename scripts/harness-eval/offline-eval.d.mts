/**
 * 离线 Agent 调度评测套件类型声明：供 TypeScript 测试与调用方检查评测报告与启动函数签名。
 */

/** 单个预设的一级工具暴露面与 Schema 预算度量结果。 */
export interface PresetSurfaceMetrics {
  readonly presetId: string
  readonly toolCount: number
  readonly toolNames: readonly string[]
  readonly schemaBytes: number
  readonly estimatedSchemaTokens: number
  readonly legacySchemaBytesWithPeripherals: number
  readonly schemaReductionRatio: number
}

/** 离线 Agent 调度评测汇总报告。 */
export interface OfflineHarnessEvalReport {
  readonly platform: NodeJS.Platform
  readonly isolatedPeripheralCount: number
  readonly isolatedPeripheralBytes: number
  readonly presets: readonly PresetSurfaceMetrics[]
  readonly cliRoundtripPassed: boolean
  readonly securityBoundariesPassed: boolean
  readonly retiredAliasPassed: boolean
}

/** 运行完整离线 Agent 调度评测并返回结构化报告。 */
export function runOfflineHarnessEvaluation(): Promise<OfflineHarnessEvalReport>

/** 装载真实 `roster.json` 启动隔离评测 Runtime 上下文。 */
export function bootRealRosterForEval(
  tempHome: string,
  options?: {
    readonly settingsPath?: string
    readonly credentialsPath?: string
    readonly includeUserRoot?: boolean
    readonly mountFixtures?: boolean
  },
): Promise<{ readonly ctx: unknown; readonly queries: unknown[]; readonly installedIds: string[] }>
