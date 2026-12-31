/**
 * 液态弹出菜单的二维有向距离场（SDF）与 Marching Squares 融合轮廓生成器。
 * 运行在 renderer；纯几何计算模块，无 DOM 副作用或持有资源。
 */

const CELL_SIZE = 4
const MAX_CONTOUR_STEPS = 2400
const BISECTION_ITERATIONS = 4
const STRAIGHT_RECT_RADIUS_EPS = 0.1
const MIN_BLEND_THRESHOLD = 0.5

/** 局部坐标系下的矩形几何描述。 */
export interface MorphRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

interface Vec2 {
  readonly x: number
  readonly y: number
}

interface GridSpec {
  readonly originX: number
  readonly originY: number
  readonly cols: number
  readonly rows: number
}

interface CellBounds {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
}

interface CellEntry {
  readonly gx: number
  readonly gy: number
  readonly inEdge: number
}

interface TraceSession {
  readonly grid: GridSpec
  readonly sample: (x: number, y: number) => number
  readonly visitedEdges: Set<number>
  readonly visitedCells: Set<number>
}

// 边缘编号约定：0=上(TL->TR)、1=右(TR->BR)、2=下(BR->BL)、3=左(BL->TL)。
const NEIGHBOR_STEP = [
  { dx: 0, dy: -1 },
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: -1, dy: 0 },
] as const

// 内点位于行进方向右侧时的无歧义出边映射（位权：TL=8, TR=4, BR=2, BL=1）。
const UNAMBIGUOUS_OUT_EDGE: Readonly<Record<number, number>> = {
  1: 2,
  2: 1,
  3: 1,
  4: 0,
  6: 0,
  7: 0,
  8: 3,
  9: 2,
  11: 1,
  12: 3,
  13: 2,
  14: 3,
}

/** 将圆角半径钳制到矩形最短半边范围内，防止生成非法 SVG 圆弧。 */
export function clampCornerRadius(radius: number, rect: MorphRect): number {
  return Math.max(0, Math.min(radius, rect.width / 2, rect.height / 2))
}

/** 生成标准圆角矩形的闭合 SVG 路径字符串。 */
export function roundedRectSvgPath(rect: MorphRect, radius: number): string {
  const r = clampCornerRadius(radius, rect)
  const { left: x, top: y, width: w, height: h } = rect
  if (r <= STRAIGHT_RECT_RADIUS_EPS) {
    return `M ${formatCoord(x)} ${formatCoord(y)} H ${formatCoord(x + w)} V ${formatCoord(y + h)} H ${formatCoord(x)} Z`
  }
  return [
    `M ${formatCoord(x + r)} ${formatCoord(y)}`,
    `H ${formatCoord(x + w - r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(x + w)} ${formatCoord(y + r)}`,
    `V ${formatCoord(y + h - r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(x + w - r)} ${formatCoord(y + h)}`,
    `H ${formatCoord(x + r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(x)} ${formatCoord(y + h - r)}`,
    `V ${formatCoord(y + r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(x + r)} ${formatCoord(y)}`,
    'Z',
  ].join(' ')
}

/**
 * 计算液滴胶囊相对目标圆角矩形的包容深度；返回值 `>= 0` 表示液滴已完全进入融合半径内部。
 */
export function gooPairDepth(
  rect: MorphRect,
  radius: number,
  pill: MorphRect,
  blend: number,
): number {
  const right = pill.left + pill.width
  const bottom = pill.top + pill.height
  const worstCorner = Math.max(
    signedRoundedBoxDistance(pill.left, pill.top, rect, radius),
    signedRoundedBoxDistance(right, pill.top, rect, radius),
    signedRoundedBoxDistance(pill.left, bottom, rect, radius),
    signedRoundedBoxDistance(right, bottom, rect, radius),
  )
  return -worstCorner - blend
}

/**
 * 生成主托盘与液滴经平滑液桥（polynomial smooth-min）融合后的闭合 SVG 轮廓路径。
 * 当一方被完全吞没或融合半径极小时退化为解析圆角路径，避免多余网格采样。
 */
export function gooPairSvgPath(
  platter: MorphRect,
  platterRadius: number,
  droplet: MorphRect,
  blend: number,
): string {
  const safeRadius = clampCornerRadius(platterRadius, platter)
  const pillRadius = Math.min(droplet.width, droplet.height) / 2
  if (gooPairDepth(platter, safeRadius, droplet, blend) >= 0) {
    return roundedRectSvgPath(platter, safeRadius)
  }
  if (gooPairDepth(droplet, pillRadius, platter, blend) >= 0) {
    return roundedRectSvgPath(droplet, pillRadius)
  }
  if (blend <= MIN_BLEND_THRESHOLD) {
    return `${roundedRectSvgPath(platter, safeRadius)} ${roundedRectSvgPath(droplet, pillRadius)}`
  }

  const session: TraceSession = {
    grid: buildUnionGrid(platter, droplet, blend + CELL_SIZE * 2),
    sample: (px, py) =>
      polynomialSmoothMin(
        signedRoundedBoxDistance(px, py, platter, safeRadius),
        signedRoundedBoxDistance(px, py, droplet, pillRadius),
        blend,
      ),
    visitedEdges: new Set<number>(),
    visitedCells: new Set<number>(),
  }

  const contours: string[] = []
  const primaryLoop = traceLoopFromSeed(session, centerOf(platter))
  if (primaryLoop !== null) contours.push(primaryLoop)
  const dropletLoop = traceLoopFromSeed(session, centerOf(droplet))
  if (dropletLoop !== null) contours.push(dropletLoop)

  return contours.length > 0 ? contours.join(' ') : roundedRectSvgPath(platter, safeRadius)
}

function buildUnionGrid(a: MorphRect, b: MorphRect, pad: number): GridSpec {
  const minX = Math.min(a.left, b.left) - pad
  const minY = Math.min(a.top, b.top) - pad
  const maxX = Math.max(a.left + a.width, b.left + b.width) + pad
  const maxY = Math.max(a.top + a.height, b.top + b.height) + pad
  const originX = Math.floor(minX / CELL_SIZE) * CELL_SIZE
  const originY = Math.floor(minY / CELL_SIZE) * CELL_SIZE
  return {
    originX,
    originY,
    cols: Math.ceil((maxX - originX) / CELL_SIZE),
    rows: Math.ceil((maxY - originY) / CELL_SIZE),
  }
}

function signedRoundedBoxDistance(px: number, py: number, rect: MorphRect, radius: number): number {
  const r = clampCornerRadius(radius, rect)
  const halfW = rect.width / 2
  const halfH = rect.height / 2
  const qx = Math.abs(px - (rect.left + halfW)) - halfW + r
  const qy = Math.abs(py - (rect.top + halfH)) - halfH + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

function polynomialSmoothMin(distA: number, distB: number, blend: number): number {
  const ratio = Math.min(1, Math.max(0, 0.5 + (0.5 * (distB - distA)) / blend))
  return distB + (distA - distB) * ratio - blend * ratio * (1 - ratio)
}

function cellBoundsAt(grid: GridSpec, gx: number, gy: number): CellBounds {
  const x0 = grid.originX + gx * CELL_SIZE
  const y0 = grid.originY + gy * CELL_SIZE
  return { x0, y0, x1: x0 + CELL_SIZE, y1: y0 + CELL_SIZE }
}

function findEntryEdge(sample: (x: number, y: number) => number, box: CellBounds): number {
  const { x0, y0, x1, y1 } = box
  if (sample(x0, y0) < 0 && sample(x1, y0) >= 0) return 0
  if (sample(x1, y0) < 0 && sample(x1, y1) >= 0) return 1
  if (sample(x1, y1) < 0 && sample(x0, y1) >= 0) return 2
  if (sample(x0, y1) < 0 && sample(x0, y0) >= 0) return 3
  return -1
}

function findFirstBoundaryCell(
  session: TraceSession,
  seedCol: number,
  topRow: number,
): CellEntry | null {
  const { grid, sample } = session
  for (let row = topRow; row < grid.rows; row += 1) {
    for (const deltaCol of [0, 1, -1]) {
      const col = seedCol + deltaCol
      if (col < 0 || col >= grid.cols) continue
      const inEdge = findEntryEdge(sample, cellBoundsAt(grid, col, row))
      if (inEdge >= 0) return { gx: col, gy: row, inEdge }
    }
  }
  return null
}

function traceLoopFromSeed(session: TraceSession, seed: Vec2): string | null {
  const { grid, sample, visitedCells } = session
  const gx = clampInt(Math.floor((seed.x - grid.originX) / CELL_SIZE), 0, grid.cols - 1)
  let gy = clampInt(Math.floor((seed.y - grid.originY) / CELL_SIZE), 0, grid.rows - 1)
  while (gy > 0 && sample(grid.originX + gx * CELL_SIZE, grid.originY + gy * CELL_SIZE) < 0) {
    gy -= 1
  }
  const entry = findFirstBoundaryCell(session, gx, gy)
  if (entry === null) return null
  if (visitedCells.has(entry.gy * grid.cols + entry.gx)) return null
  const vertices = marchContour(session, entry)
  return vertices.length >= 3 ? buildQuadraticClosedPath(vertices) : null
}

function resolveOutEdge(session: TraceSession, entry: CellEntry): number {
  const box = cellBoundsAt(session.grid, entry.gx, entry.gy)
  const { x0, y0, x1, y1 } = box
  const { sample } = session
  const mask =
    (sample(x0, y0) < 0 ? 8 : 0) |
    (sample(x1, y0) < 0 ? 4 : 0) |
    (sample(x1, y1) < 0 ? 2 : 0) |
    (sample(x0, y1) < 0 ? 1 : 0)

  if (mask === 5) {
    const isCenterInside = sample((x0 + x1) / 2, (y0 + y1) / 2) < 0
    if (entry.inEdge === 1) return isCenterInside ? 2 : 0
    return isCenterInside ? 0 : 2
  }
  if (mask === 10) {
    const isCenterInside = sample((x0 + x1) / 2, (y0 + y1) / 2) < 0
    if (entry.inEdge === 0) return isCenterInside ? 1 : 3
    return isCenterInside ? 3 : 1
  }
  return UNAMBIGUOUS_OUT_EDGE[mask] ?? -1
}

function marchContour(session: TraceSession, start: CellEntry): Vec2[] {
  const { grid, visitedEdges, visitedCells } = session
  const points: Vec2[] = []
  let current = start

  for (let step = 0; step < MAX_CONTOUR_STEPS; step += 1) {
    const cellIndex = current.gy * grid.cols + current.gx
    const directedKey = cellIndex * 4 + current.inEdge
    if (visitedEdges.has(directedKey)) return step === 0 ? [] : points
    visitedEdges.add(directedKey)
    visitedCells.add(cellIndex)

    const outEdge = resolveOutEdge(session, current)
    if (outEdge < 0) break
    points.push(locateEdgeCrossing(session, current.gx, current.gy, outEdge))

    const delta = NEIGHBOR_STEP[outEdge]!
    const nextGx = current.gx + delta.dx
    const nextGy = current.gy + delta.dy
    const nextInEdge = (outEdge + 2) % 4
    if (nextGx < 0 || nextGy < 0 || nextGx >= grid.cols || nextGy >= grid.rows) break
    if (nextGx === start.gx && nextGy === start.gy && nextInEdge === start.inEdge) break
    current = { gx: nextGx, gy: nextGy, inEdge: nextInEdge }
  }
  return points
}

function endpointsOfEdge(box: CellBounds, edge: number): readonly [Vec2, Vec2] {
  const { x0, y0, x1, y1 } = box
  if (edge === 0) {
    return [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
    ]
  }
  if (edge === 1) {
    return [
      { x: x1, y: y0 },
      { x: x1, y: y1 },
    ]
  }
  if (edge === 2) {
    return [
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ]
  }
  return [
    { x: x0, y: y1 },
    { x: x0, y: y0 },
  ]
}

function locateEdgeCrossing(session: TraceSession, gx: number, gy: number, edge: number): Vec2 {
  const [startPt, endPt] = endpointsOfEdge(cellBoundsAt(session.grid, gx, gy), edge)
  const { sample } = session
  let insidePt = startPt
  let outsidePt = endPt
  if (sample(insidePt.x, insidePt.y) > 0) {
    insidePt = endPt
    outsidePt = startPt
  }
  if (sample(insidePt.x, insidePt.y) >= 0) return midpointOf(startPt, endPt)

  for (let iter = 0; iter < BISECTION_ITERATIONS; iter += 1) {
    const mid = midpointOf(insidePt, outsidePt)
    if (sample(mid.x, mid.y) < 0) insidePt = mid
    else outsidePt = mid
  }
  return midpointOf(insidePt, outsidePt)
}

function buildQuadraticClosedPath(vertices: readonly Vec2[]): string {
  const count = vertices.length
  const initialMid = midpointOf(vertices[count - 1]!, vertices[0]!)
  const segments = [`M ${formatCoord(initialMid.x)} ${formatCoord(initialMid.y)}`]
  for (let index = 0; index < count; index += 1) {
    const control = vertices[index]!
    const following = vertices[(index + 1) % count]!
    const mid = midpointOf(control, following)
    segments.push(
      `Q ${formatCoord(control.x)} ${formatCoord(control.y)} ${formatCoord(mid.x)} ${formatCoord(mid.y)}`,
    )
  }
  segments.push('Z')
  return segments.join(' ')
}

function centerOf(rect: MorphRect): Vec2 {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

function midpointOf(a: Vec2, b: Vec2): Vec2 {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function formatCoord(value: number): string {
  return String(Math.round(value * 100) / 100)
}
