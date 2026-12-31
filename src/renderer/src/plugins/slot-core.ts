/**
 * 前端普通插槽核心：运行于 renderer，独立于 React 与 Cordis 实现声明所有权、优先级仲裁、
 * 子插槽级联释放、过期条目检查与微任务批量订阅通知。由调用方释放返回的注销函数。
 *
 * 算法语义移植自 DeepSeek Harness（ddefc45fbc，packages/client/ui-slots/src/index.ts，MIT）。
 * Copyright (c) DeepSeek Harness contributors. 许可证见 docs/upstream/dsh/LICENSE。
 */

/** 插槽的承载形态：单值覆盖、有序列表或按键索引集合。 */
export type SlotKind = 'single' | 'list' | 'keyed'

/** 单个插槽的形态与生命周期作用域声明。 */
export interface SlotSpec {
  kind: SlotKind
  scope: 'application' | 'project' | 'session'
}

/** 向已声明插槽注册贡献时提供的定位、排序与子插槽声明参数。 */
export interface SlotOptions {
  name: string
  key?: string
  id?: string
  order?: number
  priority?: number
  registrant?: string
  children?: Readonly<Record<string, SlotSpec>>
}

/** 插槽中保存的只读贡献条目。 */
export interface SlotEntry<T = unknown> {
  readonly component: T
  readonly options: SlotOptions
}

interface SlotRecord {
  spec: SlotSpec | undefined
  declaredBy: string | undefined
  epoch: number
  version: number
  entries: readonly SlotEntry[]
  listeners: Set<() => void>
  declarations: Set<() => void>
}

const EMPTY_ENTRIES: readonly SlotEntry[] = Object.freeze([])

function resolveCellKey(kind: SlotKind, options: SlotOptions): string | undefined {
  if (kind === 'keyed') return options.key
  if (kind === 'list') return options.id
  return undefined
}

function compareEntries(kind: SlotKind, left: SlotEntry, right: SlotEntry): number {
  const priorityDiff = (left.options.priority ?? 0) - (right.options.priority ?? 0)
  if (priorityDiff !== 0) return priorityDiff
  if (kind === 'list') return (left.options.order ?? 0) - (right.options.order ?? 0)
  return 0
}

function createEmptyRecord(): SlotRecord {
  return {
    spec: undefined,
    declaredBy: undefined,
    epoch: 0,
    version: 0,
    entries: EMPTY_ENTRIES,
    listeners: new Set(),
    declarations: new Set(),
  }
}

/**
 * 与界面框架解耦的插槽注册表，负责插槽树声明、竞争条目排序及订阅广播。
 */
export class SlotCore {
  private readonly records = new Map<string, SlotRecord>()
  private readonly dirtyRecords = new Set<SlotRecord>()
  private flushScheduled = false

  constructor() {
    const root = this.ensureRecord('root')
    root.spec = { kind: 'single', scope: 'application' }
    root.declaredBy = 'MyDSH'
    root.epoch = 1
  }

  /**
   * 向已声明插槽注册贡献，并可选声明子插槽。
   * @returns 幂等注销函数；调用后移除条目并级联撤销该条目声明的全部子插槽。
   * @throws 目标插槽未声明、缺少必选标识、同优先级位置冲突或子插槽已被声明时抛出错误。
   */
  register<T>(options: SlotOptions, component: T): () => void {
    const record = this.validateRegistration(options)
    const { kind } = record.spec!
    const entry: SlotEntry<T> = { options, component }

    record.entries = [...record.entries, entry].toSorted((left, right) =>
      compareEntries(kind, left, right),
    )
    this.markDirty(record)

    if (options.children !== undefined) {
      this.commitChildDeclarations(options.children, options.registrant ?? options.name)
    }

    return () => {
      if (!record.entries.includes(entry)) return
      record.entries = record.entries.filter(candidate => candidate !== entry)
      this.markDirty(record)
      if (options.children !== undefined) {
        this.cascadeReleaseChildren(options.children)
      }
    }
  }

  /** 返回指定插槽当前全部条目的只读快照；同一次变更前保持引用稳定以适配 `useSyncExternalStore`。 */
  entries(name: string): readonly SlotEntry[] {
    return this.records.get(name)?.entries ?? EMPTY_ENTRIES
  }

  /** 返回指定插槽的当前声明规格；未声明或已撤销时返回 `undefined`。 */
  spec(name: string): SlotSpec | undefined {
    return this.records.get(name)?.spec
  }

  /** 返回指定插槽的声明代次号，每次声明与撤销均单调递增。 */
  declarationEpoch(name: string): number {
    return this.records.get(name)?.epoch ?? 0
  }

  /** 检查历史持有的条目引用是否仍在注册表中存活。 */
  isLive(entry: SlotEntry): boolean {
    for (const record of this.records.values()) {
      if (record.entries.includes(entry)) return true
    }
    return false
  }

  /** 返回每个槽位单元上优先级最高（priority 数值最小）的胜出条目列表。 */
  winners<T>(name: string): readonly SlotEntry<T>[] {
    const record = this.records.get(name)
    if (record?.spec === undefined) return []
    const { kind } = record.spec
    const claimedCells = new Set<string | undefined>()
    const result: SlotEntry<T>[] = []

    for (const entry of record.entries) {
      const cell = resolveCellKey(kind, entry.options)
      if (claimedCells.has(cell)) continue
      claimedCells.add(cell)
      result.push(entry as SlotEntry<T>)
    }
    return result
  }

  /** 订阅指定插槽的条目变更（同轮多次变更在微任务中合并派发），返回取消订阅函数。 */
  subscribe(name: string, listener: () => void): () => void {
    const record = this.ensureRecord(name)
    record.listeners.add(listener)
    return () => {
      record.listeners.delete(listener)
    }
  }

  /** 订阅指定插槽的声明建立与撤销事件（同步派发，便于父撤销时先清理旧代次资源），返回取消函数。 */
  subscribeDeclaration(name: string, listener: () => void): () => void {
    const record = this.ensureRecord(name)
    record.declarations.add(listener)
    return () => {
      record.declarations.delete(listener)
    }
  }

  private validateRegistration(options: SlotOptions): SlotRecord {
    const record = this.records.get(options.name)
    if (record?.spec === undefined) {
      throw new Error(`插槽「${options.name}」尚未由父组件声明`)
    }
    const { kind } = record.spec
    if (kind === 'keyed' && !options.key) {
      throw new Error(`插槽「${options.name}」需要 key`)
    }
    if (kind === 'list' && !options.id) {
      throw new Error(`插槽「${options.name}」需要 id`)
    }

    const priority = options.priority ?? 0
    const cell = resolveCellKey(kind, options)
    const isOccupied = record.entries.some(
      existing =>
        (existing.options.priority ?? 0) === priority &&
        resolveCellKey(kind, existing.options) === cell,
    )
    if (isOccupied) {
      throw new Error(`插槽「${options.name}」的「${cell ?? '默认'}」位置已被占用`)
    }

    for (const childName of Object.keys(options.children ?? {})) {
      if (this.records.get(childName)?.spec !== undefined) {
        throw new Error(`子插槽「${childName}」已有声明者`)
      }
    }
    return record
  }

  private commitChildDeclarations(
    children: Readonly<Record<string, SlotSpec>>,
    owner: string,
  ): void {
    // 先一次性写入全部子声明再广播，防止监听器重入时观察到半建成的插槽树。
    const declaredRecords: SlotRecord[] = []
    for (const [childName, childSpec] of Object.entries(children)) {
      const child = this.ensureRecord(childName)
      child.spec = childSpec
      child.declaredBy = owner
      child.epoch += 1
      declaredRecords.push(child)
    }
    for (const child of declaredRecords) this.markDirty(child)
    for (const child of declaredRecords) this.emitDeclarations(child)
  }

  private cascadeReleaseChildren(children: Readonly<Record<string, SlotSpec>>): void {
    for (const childName of Object.keys(children)) {
      const record = this.ensureRecord(childName)
      const doomedEntries = record.entries
      record.entries = EMPTY_ENTRIES
      record.spec = undefined
      record.declaredBy = undefined
      record.epoch += 1
      this.markDirty(record)
      this.emitDeclarations(record)
      for (const doomed of doomedEntries) {
        if (doomed.options.children !== undefined) {
          this.cascadeReleaseChildren(doomed.options.children)
        }
      }
    }
  }

  private ensureRecord(name: string): SlotRecord {
    let record = this.records.get(name)
    if (record === undefined) {
      record = createEmptyRecord()
      this.records.set(name, record)
    }
    return record
  }

  private emitDeclarations(record: SlotRecord): void {
    // 按快照遍历，避免回调内取消或追加新监听污染当前代次的通知。
    const snapshot = [...record.declarations]
    for (const listener of snapshot) listener()
  }

  private markDirty(record: SlotRecord): void {
    record.version += 1
    this.dirtyRecords.add(record)
    if (this.flushScheduled) return
    this.flushScheduled = true
    queueMicrotask(() => {
      this.flushScheduled = false
      const batch = [...this.dirtyRecords]
      this.dirtyRecords.clear()
      for (const dirty of batch) {
        const snapshot = [...dirty.listeners]
        for (const listener of snapshot) listener()
      }
    })
  }
}
