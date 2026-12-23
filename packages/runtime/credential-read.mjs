/**
 * 受信任设置页按需读取本机凭据明文辅助模块：运行在后台 Runtime。
 * 仅由主进程经内部 MessagePort 调用，不通过 Typert Remote、普通配置或 Agent 工具暴露，也不输出密钥到日志。
 */

const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/** 校验凭据引用并从当前 `ctx.credentials` 按需解析明文值与来源层。 */
export async function readRuntimeCredentialSecret(ctx, payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('凭据读取请求无效')
  }
  const keys = Object.keys(payload)
  if (keys.length !== 1 || keys[0] !== 'ref') {
    throw new Error('凭据读取请求包含未知或缺失字段')
  }
  const ref = payload.ref
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.length > 200 ||
    !CREDENTIAL_REF_PATTERN.test(ref)
  ) {
    throw new Error('DSH 凭据引用必须是环境变量格式的标识符')
  }
  const credentials = ctx.get('credentials')
  if (!credentials) throw new Error('MyDSH 凭据服务尚未就绪')
  // `CredentialRef` 运行时即通过 `REF_PATTERN` 校验的环境变量字符串，此处已做同等格式校验。
  const resolved = await credentials.resolve(ref)
  if (!resolved) return { configured: false }
  return {
    configured: true,
    value: resolved.value,
    ...(typeof resolved.source === 'string' && resolved.source.length > 0
      ? { source: resolved.source }
      : {}),
  }
}
