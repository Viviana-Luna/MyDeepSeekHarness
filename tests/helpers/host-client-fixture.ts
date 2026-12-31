/**
 * Host RPC 客户端单元测试夹具模块（运行在 Vitest Node 进程）：
 * 提供模拟 RPC 成功/按方法分发/错误响应的 `fetch` 桩与请求报文提取函数；
 * 纯内存测试辅助，不发起真实网络请求。
 */
import { vi } from 'vitest'
import { callDshHost } from '../../src/main/host/host-client.ts'

/**
 * 所有 Host RPC 单元测试共用的本地环回基准地址。
 */
export const HOST_TEST_URL = new URL('http://127.0.0.1:3080/')

/**
 * 创建始终返回指定成功结果的 Host RPC `fetch` 桩，并记录请求调用参数。
 */
export function createHostOkFetch(value: unknown) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    if (typeof init?.body !== 'string') {
      throw new Error('测试请求必须包含 JSON body')
    }
    const request = JSON.parse(init.body) as { rpcId: string }
    return Response.json({
      type: 'server-response',
      rpcId: request.rpcId,
      result: { ok: true, value },
    })
  })
}

/**
 * 创建按 RPC `method` 分发固定返回值的 Host `fetch` 桩；未登记方法会立即抛错。
 */
export function createHostMethodFetch(valuesByMethod: Readonly<Record<string, unknown>>) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    if (typeof init?.body !== 'string') {
      throw new Error('测试请求必须包含 JSON body')
    }
    const request = JSON.parse(init.body) as { rpcId: string; method: string }
    if (!Object.hasOwn(valuesByMethod, request.method)) {
      throw new Error(`测试没有为 ${request.method} 配置响应`)
    }
    return Response.json({
      type: 'server-response',
      rpcId: request.rpcId,
      result: { ok: true, value: valuesByMethod[request.method] },
    })
  })
}

/**
 * 创建返回业务失败对象 `{ ok: false, error }` 的 Host RPC `fetch` 桩。
 */
export function createHostErrorFetch(errorPayload: Record<string, unknown>) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    if (typeof init?.body !== 'string') {
      throw new Error('测试请求必须包含 JSON body')
    }
    const request = JSON.parse(init.body) as { rpcId: string }
    return Response.json({
      type: 'server-response',
      rpcId: request.rpcId,
      result: { ok: false, error: errorPayload },
    })
  })
}

/**
 * 提取模拟 `fetch` 首次收到的目标 URL 与解析后的 JSON 请求体。
 * @throws 当尚未捕获请求或请求格式不符合 URL + JSON 文本约定时抛出。
 */
export function extractCapturedRequest(fetchStub: ReturnType<typeof createHostOkFetch>) {
  const [input, init] = fetchStub.mock.calls[0] ?? []
  if (!(input instanceof URL) || typeof init?.body !== 'string') {
    throw new Error('没有捕获到 Host 请求')
  }
  return {
    url: input,
    body: JSON.parse(init.body) as Record<string, unknown>,
  }
}

/**
 * 使用默认成功桩发起一次 `callDshHost` 调用并返回捕获到的请求详情。
 */
export async function callHostAndCapture(
  operation: Parameters<typeof callDshHost>[1],
  payload: Parameters<typeof callDshHost>[2],
) {
  const fetchStub = createHostOkFetch({ accepted: true })
  await callDshHost(HOST_TEST_URL, operation, payload, fetchStub)
  return extractCapturedRequest(fetchStub)
}
