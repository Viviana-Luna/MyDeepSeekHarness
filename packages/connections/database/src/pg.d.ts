/**
 * PostgreSQL 纯 JavaScript 驱动 `pg` 在 `@mydsh/database` 内部使用的最小环境类型声明。
 * 避免依赖 `@types/pg` 引入额外全局类型，仅描述本包实际调用的流式查询与连接句柄接口。
 */
declare module 'pg' {
  import type { EventEmitter } from 'node:events'
  import type { Duplex } from 'node:stream'
  import type { ConnectionOptions } from 'node:tls'

  /** 查询返回列描述符，包含列名与 PostgreSQL 类型 OID。 */
  export interface FieldDef {
    name: string
    dataTypeID: number
    format?: string
  }

  /** 自定义列值反序列化提供方，用于保持大整数与十进制数原始文本精度。 */
  export interface TypeOverridesLike {
    getTypeParser(oid: number, format?: string): (value: unknown) => unknown
  }

  /** `pg.Client` 初始化配置。 */
  export interface ClientConfig {
    host?: string
    port?: number
    user?: string
    password?: string
    database?: string
    stream?: Duplex
    ssl?: boolean | ConnectionOptions
    connectionTimeoutMillis?: number
    types?: TypeOverridesLike
  }

  /** 数组行模式下的参数化查询配置。 */
  export interface QueryArrayConfig {
    text: string
    values?: unknown[]
    rowMode?: 'array'
    types?: TypeOverridesLike
  }

  /** `pg.Client.query` 返回的数组行结果集。 */
  export interface QueryArrayResult {
    command: string
    rowCount: number | null
    rows: unknown[][]
    fields: FieldDef[]
  }

  /** 支持逐行事件流式读取的 `pg.Query` 对象。 */
  export class Query extends EventEmitter {
    readonly callback?: ((error?: Error, result?: QueryArrayResult) => void) | null
    constructor(config: QueryArrayConfig | string, values?: unknown[])
  }

  /** 单个 PostgreSQL TCP/TLS 会话客户端。 */
  export class Client extends EventEmitter {
    readonly processID: number | null
    readonly secretKey: number | null
    constructor(config?: ClientConfig)
    connect(): Promise<void>
    end(): Promise<void>
    query(query: Query): Query
    query(config: QueryArrayConfig | string, values?: unknown[]): Promise<QueryArrayResult>
  }

  const pgNamespace: {
    Client: typeof Client
    Query: typeof Query
  }
  export default pgNamespace
}
