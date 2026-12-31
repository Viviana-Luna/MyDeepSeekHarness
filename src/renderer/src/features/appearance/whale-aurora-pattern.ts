/**
 * 深海极光高密度无缝手绘涂鸦 SVG 遮罩生成器：
 * 采用确定性伪随机与环形最佳候选圆堆叠（Toroidal Mitchell Best-Candidate），
 * 将大、中、小、微四级鲸海与开发主题手绘线稿无缝互嵌铺满 420×420 瓦片，
 * 并对每级缩放反向补偿描边粗细，保证全画面呈现一致的电报级手绘单线质感。
 * 运行在 renderer；仅在模块加载时纯计算一次静态 SVG Data URL，无运行时副作用。
 */

const TILE_SIZE = 420
const WHALE_AURORA_SEED = 20_261_231

interface PlacedCircle {
  readonly x: number
  readonly y: number
  readonly r: number
}

interface PackingTier {
  readonly target: number
  readonly baseRadius: number
  readonly scaleMin: number
  readonly scaleMax: number
  readonly padding: number
  readonly maxRot: number
  readonly attempts: number
  readonly penWidth: number
  readonly motifs: readonly string[]
}

const MOTIFS = {
  whaleBig: [
    '<path d="M-21 5 C-21 -10 -7 -16 7 -14 C17 -12 22 -3 21 5 C20 11 12 15 0 15 C-13 15 -21 11 -21 5 Z"/>',
    '<path d="M20 2 C26 -2 30 -8 32 -12 C28 -6 28 -1 33 4 C28 5 24 7 19 8"/>',
    '<path d="M-19 7 C-11 9 -3 9 6 6 M-15 11 C-9 12 -3 12 2 10"/>',
    '<circle cx="-11" cy="-2" r="1.5" fill="#000" stroke="none"/>',
    '<path d="M-4 -18 C-4 -23 -8 -26 -11 -24 M-1 -18 C0 -23 4 -26 7 -23"/>',
  ].join(''),
  whaleCute: [
    '<path d="M-16 4 C-16 -7 -5 -12 6 -11 C14 -9 18 -2 17 4 C16 9 10 12 0 12 C-10 12 -16 9 -16 4 Z"/>',
    '<path d="M16 1 C21 -2 24 -7 26 -10 C22 -4 23 0 26 4 C22 5 19 6 15 7"/>',
    '<path d="M-14 6 C-8 8 -2 8 4 6"/>',
    '<circle cx="-8.5" cy="-1.5" r="1.3" fill="#000" stroke="none"/>',
  ].join(''),
  whaleTail: [
    '<path d="M0 14 C0 5 -2 -1 -9 -5 C-16 -9 -20 -5 -17 0 C-14 5 -6 5 -2 4"/>',
    '<path d="M0 14 C0 5 2 -1 9 -5 C16 -9 20 -5 17 0 C14 5 6 5 2 4"/>',
    '<path d="M-15 15 Q-7.5 11 0 15 T15 15"/>',
  ].join(''),
  jellyfish: [
    '<path d="M-14 -1 C-14 -12 -7 -17 0 -17 C7 -17 14 -12 14 -1 C9 3 4 0 0 3 C-4 0 -9 3 -14 -1 Z"/>',
    '<path d="M-8 3 C-10 9 -5 14 -8 19 M0 4 C2 10 -2 15 0 20 M8 3 C10 9 5 14 8 19"/>',
    '<path d="M-7 -9 A6.5 6.5 0 0 1 2 -13"/>',
  ].join(''),
  fish: [
    '<path d="M-14 0 C-10 -9 2 -10 10 -2 C13 -6 16 -8 18 -8 L15 0 L18 8 C16 8 13 6 10 2 C2 10 -10 9 -14 0 Z"/>',
    '<path d="M-4 -6 C-2 -2 -2 2 -4 6"/>',
    '<circle cx="-8" cy="-1.5" r="1.3" fill="#000" stroke="none"/>',
  ].join(''),
  shell: [
    '<path d="M-15 6 C-17 -7 -8 -15 0 -15 C8 -15 17 -7 15 6 L6 12 L-6 12 Z"/>',
    '<path d="M0 11 V-14 M-2.5 11 L-9 -10 M2.5 11 L9 -10 M-5 11 L-12 -3 M5 11 L12 -3"/>',
  ].join(''),
  nautilus:
    '<path d="M0 0 C3 -3 7 -2 8 2 C9 7 4 12 -2 12 C-9 12 -14 6 -13 -2 C-12 -11 -4 -16 5 -15 C14 -14 18 -6 16 4 C14 13 6 17 -4 16"/>',
  starfish:
    '<path d="M0 -15 L4.2 -5 L15 -4.5 L6.8 2.5 L9.8 14 L0 7.6 L-9.8 14 L-6.8 2.5 L-15 -4.5 L-4.2 -5 Z"/><circle cx="0" cy="0" r="2"/>',
  paperBoat: [
    '<path d="M-19 4 L19 4 L13 13 L-13 13 Z"/>',
    '<path d="M-11 4 L0 -14 L11 4 M0 -14 V4"/>',
    '<path d="M-16 18 Q-8 15 0 18 T16 18"/>',
  ].join(''),
  bottle: [
    '<path d="M-5 -15 H5 V-9 L10 -3 V13 A4 4 0 0 1 6 17 H-6 A4 4 0 0 1 -10 13 V-3 L-5 -9 Z"/>',
    '<path d="M-6 -15 H6 M-6 2 L6 -1 M-4 9 L5 7 M-3 -19 H3 V-15 H-3 Z"/>',
  ].join(''),
  anchor: [
    '<circle cx="0" cy="-12" r="3.5"/>',
    '<path d="M0 -8.5 V13 M-8 -3 H8 M-14 5 C-12 14 -5 16 0 13 C5 16 12 14 14 5"/>',
    '<path d="M-16 7 L-14 4 L-10 6 M16 7 L14 4 L10 6"/>',
  ].join(''),
  lighthouse: [
    '<path d="M-7 16 L-5 -6 H5 L7 16 Z M-8 -6 H8 M-5 -6 V-12 L0 -16 L5 -12 V-6"/>',
    '<path d="M-6 2 H6 M-6 9 H6 M-11 16 H11 M10 -10 L16 -12 M10 -7 L16 -6 M-10 -10 L-16 -12"/>',
  ].join(''),
  coral:
    '<path d="M0 16 V-4 M0 7 C-6 5 -11 1 -12 -6 M0 2 C7 0 11 -4 12 -11 M-6 2 C-8 -2 -7 -7 -5 -12 M6 -2 C9 -4 14 -3 16 -6 M-8 16 H8"/>',
  waves:
    '<path d="M-17 -5 Q-8.5 -12 0 -5 T17 -5 M-17 3 Q-8.5 -4 0 3 T17 3 M-12 10 Q-6 5 0 10 T12 10"/>',
  bubbles:
    '<circle cx="-6" cy="5" r="7.5"/><path d="M-9.5 2.5 A4 4 0 0 1 -6 -0.5"/><circle cx="7" cy="-6" r="5"/><circle cx="11" cy="7" r="3"/>',
  moonStar: [
    '<path d="M4 -14 A14 14 0 1 0 15 8 A10.5 10.5 0 1 1 4 -14 Z"/>',
    '<path d="M12 -12 L13.8 -7.8 L18 -6 L13.8 -4.2 L12 0 L10.2 -4.2 L6 -6 L10.2 -7.8 Z"/>',
  ].join(''),
  compass:
    '<circle cx="0" cy="0" r="14"/><path d="M0 -10 L3.2 -3.2 L10 0 L3.2 3.2 L0 10 L-3.2 3.2 L-10 0 L-3.2 -3.2 Z"/><circle cx="0" cy="0" r="1.8" fill="#000" stroke="none"/>',
  terminal:
    '<rect x="-17" y="-12" width="34" height="24" rx="5"/><path d="M-17 -5 H17 M-10 0 L-4 4 L-10 8 M-1 8 H9"/>',
  codeBrackets: '<path d="M-9 -8 L-17 0 L-9 8 M9 -8 L17 0 L9 8 M3 -10 L-3 10"/>',
  braces: [
    '<path d="M-6 -13 C-12 -13 -11 -7 -11 -3 C-11 -1 -13 0 -16 0 C-13 0 -11 1 -11 3 C-11 7 -12 13 -6 13"/>',
    '<path d="M6 -13 C12 -13 11 -7 11 -3 C11 -1 13 0 16 0 C13 0 11 1 11 3 C11 7 12 13 6 13"/>',
    '<circle cx="0" cy="0" r="1.7" fill="#000" stroke="none"/>',
  ].join(''),
  paperPlane: '<path d="M-16 0 L17 -11 L7 13 L-1 4 Z M-1 4 L17 -11"/>',
  sparklePair: [
    '<path d="M-4 -15 C-3 -4 -3 -4 8 -3 C-3 -2 -3 -2 -4 9 C-5 -2 -5 -2 -16 -3 C-5 -4 -5 -4 -4 -15 Z"/>',
    '<path d="M12 3 C12.6 8 12.6 8 18 8.6 C12.6 9.2 12.6 9.2 12 14.2 C11.4 9.2 11.4 9.2 6 8.6 C11.4 8 11.4 8 12 3 Z"/>',
  ].join(''),
  cloud: '<path d="M-12 9 H12 A7 7 0 0 0 13 -4.5 A9.5 9.5 0 0 0 -5 -8 A7.5 7.5 0 0 0 -12 9 Z"/>',
  coffee: [
    '<path d="M-12 -4 H9 V7 A8 8 0 0 1 1 15 H-4 A8 8 0 0 1 -12 7 Z M9 -1 H13.5 A4.5 4.5 0 0 1 13.5 8 H9"/>',
    '<path d="M-6 -9 C-6 -12 -3 -13 -3 -16 M2 -9 C2 -12 5 -13 5 -16"/>',
  ].join(''),
  planet:
    '<circle cx="0" cy="0" r="9"/><ellipse cx="0" cy="0" rx="19" ry="6.2" transform="rotate(-22)"/>',
  musicNote:
    '<path d="M-4 9 V-11 L12 -14 V6 M-4 -5 L12 -8"/><circle cx="-7.5" cy="9.5" r="3.8"/><circle cx="8.5" cy="6.5" r="3.8"/>',
  origamiBird: '<path d="M-16 2 L-4 -10 L4 0 L16 -8 L9 6 L-6 10 Z M-4 -10 L-6 10 M4 0 L-6 10"/>',
  rocket:
    '<path d="M0 -16 C7 -10 8 0 6 8 H-6 C-8 0 -7 -10 0 -16 Z M-6 3 L-12 9 L-6 8 M6 3 L12 9 L6 8 M-3 12 L0 16 L3 12"/><circle cx="0" cy="-3" r="3"/>',
  miniWave: '<path d="M-10 0 Q-5 -5 0 0 T10 0 M-7 5 Q-3.5 1 0 5 T7 5"/>',
  miniMoon: '<path d="M2 -8 A8 8 0 1 0 9 5 A6 6 0 1 1 2 -8 Z"/>',
  miniStar: '<path d="M0 -8 L2.2 -2.2 L8 0 L2.2 2.2 L0 8 L-2.2 2.2 L-8 0 L-2.2 -2.2 Z"/>',
  miniDiamond:
    '<path d="M0 -7 L6 0 L0 7 L-6 0 Z"/><circle cx="0" cy="0" r="1.3" fill="#000" stroke="none"/>',
  miniHeart:
    '<path d="M0 6.5 C-7 2 -9 -2 -6.5 -6 C-4 -8.5 -1 -6.5 0 -3.5 C1 -6.5 4 -8.5 6.5 -6 C9 -2 7 2 0 6.5 Z"/>',
  miniCloud:
    '<path d="M-7 4 H7 A4.5 4.5 0 0 0 7.5 -2.5 A6 6 0 0 0 -3 -4.5 A4.5 4.5 0 0 0 -7 4 Z"/>',
  miniBubbles:
    '<circle cx="-3.5" cy="2" r="4"/><circle cx="4" cy="-3" r="2.6"/><circle cx="5" cy="4.5" r="1.5"/>',
  miniSwirl: '<path d="M-7 2 C-6 -5 2 -6 4 -1 C6 3 2 7 -2 6"/>',
  miniSpark: '<path d="M0 -5 L1.3 -1.3 L5 0 L1.3 1.3 L0 5 L-1.3 1.3 L-5 0 L-1.3 -1.3 Z"/>',
  miniPlus: '<path d="M-4 0 H4 M0 -4 V4"/>',
  miniRing: '<circle cx="0" cy="0" r="3.4"/>',
  miniDotCluster:
    '<circle cx="-3.5" cy="-1.5" r="1.5" fill="#000" stroke="none"/><circle cx="3" cy="2.5" r="1.3" fill="#000" stroke="none"/><circle cx="2" cy="-3.5" r="1" fill="#000" stroke="none"/>',
} as const

const WHALE_AURORA_TIERS: readonly PackingTier[] = [
  {
    target: 11,
    baseRadius: 21,
    scaleMin: 1.18,
    scaleMax: 1.36,
    padding: 4.5,
    maxRot: 22,
    attempts: 260,
    penWidth: 1.75,
    motifs: [
      MOTIFS.whaleBig,
      MOTIFS.jellyfish,
      MOTIFS.paperBoat,
      MOTIFS.lighthouse,
      MOTIFS.moonStar,
      MOTIFS.compass,
      MOTIFS.bottle,
      MOTIFS.nautilus,
      MOTIFS.whaleTail,
      MOTIFS.coral,
      MOTIFS.planet,
    ],
  },
  {
    target: 28,
    baseRadius: 17.5,
    scaleMin: 0.88,
    scaleMax: 1.06,
    padding: 3.8,
    maxRot: 26,
    attempts: 240,
    penWidth: 1.65,
    motifs: [
      MOTIFS.whaleCute,
      MOTIFS.fish,
      MOTIFS.shell,
      MOTIFS.starfish,
      MOTIFS.anchor,
      MOTIFS.waves,
      MOTIFS.bubbles,
      MOTIFS.terminal,
      MOTIFS.codeBrackets,
      MOTIFS.braces,
      MOTIFS.paperPlane,
      MOTIFS.sparklePair,
      MOTIFS.cloud,
      MOTIFS.coffee,
      MOTIFS.musicNote,
      MOTIFS.origamiBird,
      MOTIFS.rocket,
      MOTIFS.whaleCute,
      MOTIFS.fish,
      MOTIFS.shell,
      MOTIFS.bubbles,
      MOTIFS.paperPlane,
      MOTIFS.starfish,
      MOTIFS.cloud,
      MOTIFS.waves,
      MOTIFS.sparklePair,
      MOTIFS.anchor,
      MOTIFS.codeBrackets,
    ],
  },
  {
    target: 36,
    baseRadius: 11.5,
    scaleMin: 0.82,
    scaleMax: 1.02,
    padding: 2.8,
    maxRot: 30,
    attempts: 220,
    penWidth: 1.45,
    motifs: [
      MOTIFS.miniWave,
      MOTIFS.miniMoon,
      MOTIFS.miniStar,
      MOTIFS.miniBubbles,
      MOTIFS.miniCloud,
      MOTIFS.miniDiamond,
      MOTIFS.miniSwirl,
      MOTIFS.miniHeart,
    ],
  },
  {
    target: 42,
    baseRadius: 6,
    scaleMin: 0.85,
    scaleMax: 1.1,
    padding: 2,
    maxRot: 45,
    attempts: 180,
    penWidth: 1.35,
    motifs: [MOTIFS.miniSpark, MOTIFS.miniRing, MOTIFS.miniPlus, MOTIFS.miniDotCluster],
  },
]

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

function toroidalDistanceSq(ax: number, ay: number, bx: number, by: number): number {
  let dx = Math.abs(ax - bx)
  let dy = Math.abs(ay - by)
  if (dx > TILE_SIZE / 2) dx = TILE_SIZE - dx
  if (dy > TILE_SIZE / 2) dy = TILE_SIZE - dy
  return dx * dx + dy * dy
}

function renderWrappedMotif(input: {
  readonly body: string
  readonly x: number
  readonly y: number
  readonly rot: number
  readonly scale: number
  readonly strokeWidth: number
}): string {
  const margin = Math.ceil(28 * input.scale) + 6
  const xs = [input.x]
  const ys = [input.y]
  if (input.x < margin) xs.push(input.x + TILE_SIZE)
  if (input.x > TILE_SIZE - margin) xs.push(input.x - TILE_SIZE)
  if (input.y < margin) ys.push(input.y + TILE_SIZE)
  if (input.y > TILE_SIZE - margin) ys.push(input.y - TILE_SIZE)
  const out: string[] = []
  const sw = input.strokeWidth.toFixed(2)
  const scaleText = input.scale.toFixed(2)
  for (const px of xs) {
    for (const py of ys) {
      out.push(
        `<g transform="translate(${px.toFixed(1)} ${py.toFixed(1)}) rotate(${String(input.rot)}) scale(${scaleText})" stroke-width="${sw}">${input.body}</g>`,
      )
    }
  }
  return out.join('')
}

function findBestCandidate(
  placed: readonly PlacedCircle[],
  radius: number,
  attempts: number,
  rand: () => number,
): { readonly x: number; readonly y: number } | null {
  let best: { readonly x: number; readonly y: number } | null = null
  let bestClearance = -Infinity
  for (let i = 0; i < attempts; i += 1) {
    const x = rand() * TILE_SIZE
    const y = rand() * TILE_SIZE
    let minClearance = Infinity
    let collides = false
    for (const other of placed) {
      const minDist = radius + other.r
      const distSq = toroidalDistanceSq(x, y, other.x, other.y)
      if (distSq < minDist * minDist) {
        collides = true
        break
      }
      const clearance = Math.sqrt(distSq) - minDist
      if (clearance < minClearance) minClearance = clearance
    }
    if (!collides && minClearance > bestClearance) {
      bestClearance = minClearance
      best = { x, y }
    }
  }
  return best
}

function buildWhaleAuroraSvg(): string {
  const rand = createMulberry32(WHALE_AURORA_SEED)
  const placed: PlacedCircle[] = []
  const parts: string[] = []
  for (const tier of WHALE_AURORA_TIERS) {
    for (let index = 0; index < tier.target; index += 1) {
      const body = tier.motifs[index % tier.motifs.length]!
      const scale = tier.scaleMin + rand() * (tier.scaleMax - tier.scaleMin)
      const radius = tier.baseRadius * scale + tier.padding
      const point = findBestCandidate(placed, radius, tier.attempts, rand)
      if (point === null) continue
      placed.push({ x: point.x, y: point.y, r: radius })
      const rot = Math.round((rand() * 2 - 1) * tier.maxRot)
      // 按缩放比例反向补偿笔宽，保证不同大小的元素保持一致的手绘单线粗细。
      parts.push(
        renderWrappedMotif({
          body,
          x: point.x,
          y: point.y,
          rot,
          scale,
          strokeWidth: tier.penWidth / scale,
        }),
      )
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(TILE_SIZE)}" height="${String(TILE_SIZE)}" viewBox="0 0 ${String(TILE_SIZE)} ${String(TILE_SIZE)}" fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">`,
    parts.join(''),
    '</svg>',
  ].join('')
}

/** 深海极光高密度鲸海手绘涂鸦 SVG Mask Data URL。 */
export const WHALE_AURORA_PATTERN_URL = `url("data:image/svg+xml,${encodeURIComponent(buildWhaleAuroraSvg())}")`
