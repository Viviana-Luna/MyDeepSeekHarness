/**
 * 受信任设置页按需读取本机凭据明文辅助模块：运行在后台 Runtime。
 * 仅由主进程经内部 MessagePort `internal-call` 通道调用，不通过 Typert Remote、普通配置或 Agent 工具暴露，
 * 仅允许读取私有凭据文件（`file` 层）或已声明的模型提供商凭据引用，禁止借此探测任意宿主环境变量。
 */

const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

function collectDeclaredCredentialRefsFromRecord(node, refs) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectDeclaredCredentialRefsFromRecord(item, refs)
    return
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'apiKeyEnv' && typeof value === 'string' && CREDENTIAL_REF_PATTERN.test(value)) {
      refs.add(value)
    } else if (value && typeof value === 'object') {
      collectDeclaredCredentialRefsFromRecord(value, refs)
    }
  }
}

function collectProviderNativeAuthRefs(providers, refs) {
  if (!Array.isArray(providers)) return
  for (const item of providers) {
    const envs = item?.nativeAuth?.env
    if (!Array.isArray(envs)) continue
    for (const envName of envs) {
      if (typeof envName === 'string' && CREDENTIAL_REF_PATTERN.test(envName)) refs.add(envName)
    }
  }
}

async function isDeclaredProviderCredentialRef(ctx, ref) {
  const declared = new Set()
  const llm = ctx.get('llm')
  if (typeof llm?.listConfigurableProviders === 'function') {
    try {
      collectProviderNativeAuthRefs(await llm.listConfigurableProviders(), declared)
    } catch {
      /* 提供商目录未就绪时继续检查设置快照。 */
    }
  }
  const settings = ctx.get('settings')
  if (typeof settings?.read === 'function') {
    try {
      const snapshot = await settings.read()
      collectDeclaredCredentialRefsFromRecord(snapshot?.namespaces ?? snapshot, declared)
    } catch {
      /* 设置快照不可用时不扩大放行范围。 */
    }
  }
  return declared.has(ref)
}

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
  if (resolved.source !== 'file' && !(await isDeclaredProviderCredentialRef(ctx, ref))) {
    throw new Error('仅允许按需读取本机凭据文件或模型提供商声明的凭据引用')
  }
  return {
    configured: true,
    value: resolved.value,
    ...(typeof resolved.source === 'string' && resolved.source.length > 0
      ? { source: resolved.source }
      : {}),
  }
}
