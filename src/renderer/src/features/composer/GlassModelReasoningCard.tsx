/**
 * 输入区模型菜单的液态玻璃星芒推理等级卡：将 MyDSH 动态推理档位映射到 my-liquid-glass-ui 的
 * GlassReasoningBar，保留完整档位名称、说明文案、无障碍滑块语义与无档位自动隐藏行为。
 * 运行在 renderer；动画帧和观察器生命周期完全由 GlassReasoningBar 内部托管与释放。
 */
import {
  GlassReasoningBar,
  GlassTextSwap,
  type ReasoningEffortLevel,
  type ReasoningEffortOption,
} from 'my-liquid-glass-ui'
import { useMemo } from 'react'
import {
  resolveEffortChoiceIndex,
  type ReasoningEffortChoice,
} from '../../shared/ui/ReasoningEffortSlider.tsx'
import styles from './ComposerControls.module.css'

const GLASS_REASONING_TIERS: readonly ReasoningEffortLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const EFFORT_ID_TO_TIER: Readonly<Record<string, ReasoningEffortLevel>> = {
  off: 'off',
  none: 'off',
  disabled: 'off',
  minimal: 'minimal',
  min: 'minimal',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  normal: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  'extra-high': 'xhigh',
  max: 'max',
  maximum: 'max',
}

/** 映射后的星芒推理滑块数据模型。 */
export interface MappedGlassReasoning {
  readonly options: readonly ReasoningEffortOption[]
  readonly selectedTier: ReasoningEffortLevel
  readonly activeChoice: ReasoningEffortChoice | undefined
  readonly choiceByTier: ReadonlyMap<ReasoningEffortLevel, ReasoningEffortChoice>
}

function resolvePreferredTier(
  choice: ReasoningEffortChoice,
  index: number,
  total: number,
): ReasoningEffortLevel {
  if (choice.id === undefined) return 'off'
  const normalized = choice.id.trim().toLowerCase()
  const known = EFFORT_ID_TO_TIER[normalized]
  if (known !== undefined) return known
  const ratio = total <= 1 ? 1 : index / (total - 1)
  const tierIndex = Math.round(ratio * (GLASS_REASONING_TIERS.length - 1))
  return GLASS_REASONING_TIERS[tierIndex] ?? 'medium'
}

function claimUniqueTier(
  preferred: ReasoningEffortLevel,
  used: ReadonlySet<ReasoningEffortLevel>,
): ReasoningEffortLevel {
  if (!used.has(preferred)) return preferred
  const start = GLASS_REASONING_TIERS.indexOf(preferred)
  for (let offset = 1; offset < GLASS_REASONING_TIERS.length; offset += 1) {
    const forward = GLASS_REASONING_TIERS[start + offset]
    if (forward !== undefined && !used.has(forward)) return forward
    const backward = GLASS_REASONING_TIERS[start - offset]
    if (backward !== undefined && !used.has(backward)) return backward
  }
  return preferred
}

/**
 * 将 MyDSH 模型目录给出的任意有序推理档位列表映射为 GlassReasoningBar 所需的唯一档位键，
 * 确保包括「默认」（`id: undefined`）或自定义档位名在内的每个档位都可无损回传原始选项。
 */
export function mapChoicesToGlassReasoning(
  choices: readonly ReasoningEffortChoice[],
  selectedId: string | undefined,
): MappedGlassReasoning {
  const used = new Set<ReasoningEffortLevel>()
  const choiceByTier = new Map<ReasoningEffortLevel, ReasoningEffortChoice>()
  const options: ReasoningEffortOption[] = []

  for (let index = 0; index < choices.length; index += 1) {
    const choice = choices[index]
    if (choice === undefined) continue
    const preferred = resolvePreferredTier(choice, index, choices.length)
    const tier = claimUniqueTier(preferred, used)
    used.add(tier)
    choiceByTier.set(tier, choice)
    options.push({
      value: tier,
      label: choice.label,
      ...(choice.description !== undefined ? { description: choice.description } : {}),
    })
  }

  const selectedIndex = resolveEffortChoiceIndex(choices, selectedId)
  const safeIndex = selectedIndex >= 0 ? selectedIndex : 0
  const selectedTier = options[safeIndex]?.value ?? options[0]?.value ?? 'off'
  const activeChoice = choices[safeIndex] ?? choices[0]

  return { options, selectedTier, activeChoice, choiceByTier }
}

/** 液态玻璃星芒推理等级卡片属性。 */
export interface GlassModelReasoningCardProps {
  readonly choices: readonly ReasoningEffortChoice[]
  readonly selectedId: string | undefined
  readonly disabled?: boolean | undefined
  readonly label?: string | undefined
  readonly onChange: (choice: ReasoningEffortChoice) => void
}

/** 在输入区模型菜单底部呈现 my-liquid-glass-ui 星芒流光推理等级滑块卡。 */
export function GlassModelReasoningCard({
  choices,
  selectedId,
  disabled = false,
  label = '推理等级',
  onChange,
}: GlassModelReasoningCardProps) {
  const mapped = useMemo(
    () => mapChoicesToGlassReasoning(choices, selectedId),
    [choices, selectedId],
  )

  if (mapped.options.length === 0) return null
  const description = mapped.activeChoice?.description

  return (
    <div
      className={styles.glassReasoningWrap}
      data-reasoning-slider="true"
      data-glass-reasoning="true"
    >
      <div className={styles.glassReasoningHeader}>
        <span className={styles.glassReasoningTitle}>{label}</span>
        <span className={styles.glassReasoningValue}>
          <GlassTextSwap text={mapped.activeChoice?.label ?? ''} />
        </span>
      </div>
      <GlassReasoningBar
        title={label}
        value={mapped.selectedTier}
        options={mapped.options}
        framed={false}
        size="sm"
        disabled={disabled}
        className={styles.glassReasoningTrack ?? ''}
        onValueChange={level => {
          const picked = mapped.choiceByTier.get(level)
          if (picked !== undefined) onChange(picked)
        }}
      />
      {description !== undefined && description !== '' && (
        <p className={styles.glassReasoningDescription}>{description}</p>
      )}
    </div>
  )
}
