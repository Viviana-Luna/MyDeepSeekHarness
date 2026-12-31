/**
 * 连接访问授权共享类型声明：定义连接版本指纹身份与会话授权摘要，不包含凭据密文或活动网络句柄。
 */

/** 授权记录绑定的连接版本身份；SSH 类型额外绑定已确认的服务器主机指纹。 */
export interface ConnectionIdentity {
  kind: 'database' | 'ssh'
  id: string
  revision: number
  fingerprint?: string
}

/** 供后台服务与轨迹审计使用的会话写入同意摘要，不可作为工具入参凭证。 */
export interface ConnectionConsentView {
  id: string
  sessionId: string
  connection: ConnectionIdentity
  dependencies: ConnectionIdentity[]
  name: string
}
