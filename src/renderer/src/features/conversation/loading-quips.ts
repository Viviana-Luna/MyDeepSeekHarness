/**
 * 对话等待回复时的加载小笑话模块：提供 38 条中文趣味加载文案、跨轮不撞车的 Fisher-Yates 洗牌算法，
 * 以及感知页面可见性与「减少动态」偏好的平滑轮换 Hook。
 * 运行在 renderer；`useRotatingLoadingQuip` 持有轮换定时器与事件监听，并在停用或卸载时释放。
 */
import { useEffect, useState } from 'react'

/** 等待回复时相邻两条加载小笑话之间的默认切换间隔（毫秒）。 */
export const LOADING_QUIP_INTERVAL_MS = 3_400

/** 等待模型回复时轮换展示的 38 条趣味中文加载小笑话清单。 */
export const LOADING_QUIPS: readonly string[] = [
  '蓝色大肥鱼正在点数手里的 Token 票…',
  '给蓝色大肥鱼投喂了一把上下文…',
  '正在把 Token 票一张张压平放进槽里…',
  '大肥鱼偷偷擦亮了今天的代码滤镜…',
  '蓝色大肥鱼 DeepSeek 正在深海打捞最靠谱的代码…',
  '正在向大肥鱼申请一张加急推理券…',
  '蓝色大肥鱼正在埋头狂炫大白饭…',
  '大肥鱼吃饱大白饭就来给你写代码…',
  '正在用 Token 票给大肥鱼换一碗大白饭…',
  '大肥鱼扒拉了两口大白饭，思路突然通了…',
  '正在确认大肥鱼碗里的大白饭够不够跑完这轮…',
  '燃咖啡机，启动！',
  '正在说服编译器这绝对不是 Bug，是特性…',
  '正在向小黄鸭严肃复盘你的需求…',
  '正在给缓存擦拭不存在的灰尘…',
  '正在把“在我机器上能跑”翻译成真正能跑…',
  '正在假装自己读完了三百页文档…',
  '正在试图用 O(1) 的心态解决 O(n²) 的难题…',
  '正在祈祷这次不用再清一次 node_modules…',
  '正在把咖啡因悄悄转换成 TypeScript 类型…',
  '正在递归地确认自己没有陷入死循环…',
  '正在和括号配对达成友好和解…',
  '正在从祖传代码里小心翼翼拆一颗定时炸弹…',
  '正在把临时方案包装得像架构设计…',
  '正在给异步回调发一张排队叫号单…',
  '正在检查有没有少写一个该死的分号…',
  '正在认真分辨这是需求变更还是灵光一闪…',
  '正在用量子力学解释为什么刚才还报错…',
  '正在给线程们分座位，防止它们抢资源打架…',
  '正在把一整团面条代码梳成顺滑的直发…',
  '正在悄悄把 TODO 变成已经 DONE…',
  '正在把灵感压缩到刚好塞进上下文窗口…',
  '正在给正则引擎递一杯降压茶…',
  '正在和 Git 合并冲突展开和平谈判…',
  '正在把零散的字节拼成你想要的样子…',
  '正在替你把坑先踩一遍，确认安全再上…',
  '正在给主进程和渲染进程传小纸条…',
  '正在给变量起一个比 temp2 更有尊严的名字…',
]

interface QuipCycleState {
  readonly sequence: readonly number[]
  readonly position: number
}

function randomIntegerInRange(random: () => number, maxInclusive: number): number {
  const scaled = Math.floor(random() * (maxInclusive + 1))
  return Math.max(0, Math.min(maxInclusive, scaled))
}

function swapItems(list: number[], left: number, right: number): void {
  const saved = list[left]!
  list[left] = list[right]!
  list[right] = saved
}

/**
 * 使用 Fisher-Yates 算法生成 `0..length-1` 的随机遍历顺序；
 * 当传入 `avoidFirst` 且 `length > 1` 时，确保首项不与上一轮末项重复。
 */
export function createQuipOrder(
  length: number,
  avoidFirst?: number,
  random: () => number = Math.random,
): readonly number[] {
  if (length <= 0) return []
  const indices = Array.from({ length }, (_, index) => index)
  for (let current = length - 1; current > 0; current -= 1) {
    const target = randomIntegerInRange(random, current)
    swapItems(indices, current, target)
  }
  if (avoidFirst !== undefined && length > 1 && indices[0] === avoidFirst) {
    const replacement = 1 + randomIntegerInRange(random, length - 2)
    swapItems(indices, 0, replacement)
  }
  return indices
}

function buildInitialCycle(): QuipCycleState {
  return { sequence: createQuipOrder(LOADING_QUIPS.length), position: 0 }
}

function stepQuipCycle(state: QuipCycleState): QuipCycleState {
  const nextPosition = state.position + 1
  if (nextPosition < state.sequence.length) {
    return { sequence: state.sequence, position: nextPosition }
  }
  const trailingIndex = state.sequence[state.position]
  return {
    sequence: createQuipOrder(LOADING_QUIPS.length, trailingIndex),
    position: 0,
  }
}

function queryReducedMotionMedia(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  return window.matchMedia('(prefers-reduced-motion: reduce)')
}

/**
 * 按固定间隔平滑轮换加载小笑话；页面隐藏或系统开启「减少动态」时自动暂停，
 * 停用或卸载时彻底释放定时器与事件监听。
 */
export function useRotatingLoadingQuip(active: boolean): string {
  const [cycle, setCycle] = useState<QuipCycleState>(buildInitialCycle)

  useEffect(() => {
    if (!active) return
    const motionMedia = queryReducedMotionMedia()
    let intervalHandle: ReturnType<typeof setInterval> | null = null

    const clearRotation = () => {
      if (intervalHandle === null) return
      clearInterval(intervalHandle)
      intervalHandle = null
    }

    const reconcileRotation = () => {
      const isDocumentHidden = typeof document !== 'undefined' && document.hidden
      if (isDocumentHidden || motionMedia?.matches === true) {
        clearRotation()
        return
      }
      if (intervalHandle !== null) return
      intervalHandle = setInterval(() => {
        setCycle(stepQuipCycle)
      }, LOADING_QUIP_INTERVAL_MS)
    }

    reconcileRotation()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', reconcileRotation)
    }
    motionMedia?.addEventListener?.('change', reconcileRotation)

    return () => {
      clearRotation()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', reconcileRotation)
      }
      motionMedia?.removeEventListener?.('change', reconcileRotation)
    }
  }, [active])

  const quipIndex = cycle.sequence[cycle.position] ?? 0
  return LOADING_QUIPS[quipIndex] ?? LOADING_QUIPS[0]!
}
