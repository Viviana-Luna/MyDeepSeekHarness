/**
 * MySQL TLS 握手证书错误识别工具：匹配不同 Node 版本下不受信任证书或自签名证书的错误文本。
 * 运行在连接验收工作进程及单元测试中，无外部资源或副作用。
 */

const UNTRUSTED_CERT_PATTERN =
  /^(?:self[- ]signed certificate(?: in certificate chain)?|unable to verify (?:the )?first certificate)$/i

/**
 * 判断 mysql2 抛出的错误是否属于不受信任证书或自签名证书链拒绝。
 * @param {unknown} error 待识别的驱动错误对象。
 * @returns {boolean} 命中证书信任校验失败时返回 `true`，其余网络、认证或主机名错误返回 `false`。
 */
export function isUntrustedCertificateError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code !== 'HANDSHAKE_SSL_ERROR') return false
  return typeof error.message === 'string' && UNTRUSTED_CERT_PATTERN.test(error.message)
}
