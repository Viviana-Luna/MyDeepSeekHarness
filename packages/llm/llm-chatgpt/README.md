# ChatGPT 订阅模型提供商

`@mydsh/llm-chatgpt` 是 MyDSH 自有的 Cordis 模型插件，提供商路由标识为 `chatgpt-subscription`。
它基于官方 Sign in with ChatGPT（SIWC）授权流程与公开 Responses 接口工作，不依赖 pi-ai 或任何外部 CLI。

## 账号授权与凭据存储

- 在「设置 → ChatGPT 订阅」中发起连接后，通过系统浏览器打开官方授权页完成登录。
- 首次授权以 `MyDSH` 作为客户端名称提示，并持久化稳定主机标识（`llm-chatgpt/host`）与服务端签发的客户端 ID。
- 回调返回的新客户端 ID 会先落盘为待完成注册；若令牌交换中断或失败，后续重试继续复用该注册，但在 ID Token 签名与上下文验证完成前不会激活模型调用。
- 授权使用 PKCE（`S256`），通过 `jose` 校验 ID Token 的 RS256 签名、签发方、受众、有效期及 `nonce`。
- 只有同时获得 `resource.invoke` 与 `chatgpt.tokens.use.direct` 作用域后才开放推理；仅完成身份登录时，设置页会提示继续补充订阅授权。
- OAuth 回调服务只在授权窗口期间监听 `127.0.0.1` 的临时端口与固定路径 `/auth/callback`；完成、失败、取消、超时或插件释放时立即关闭监听。桌面内部交互始终走 IPC／Typert。
- 凭据保存在 MyDSH 私有凭据文件的 `llm-chatgpt/account` 条目下，不读取其他客户端的凭据，也不向 renderer 透传访问令牌或刷新令牌。
- 断开连接会尝试调用远端撤销接口并清除本机令牌，同时保留客户端注册以便再次登录；远端撤销未获确认时会明确提示。移除本机注册前需先断开连接，且不会删除 ChatGPT 账号端的应用记录。

## Responses 调用与流式协议

- 从 `https://api.openai.com/v1/models` 拉取当前账号的可见文本模型目录及其原生推理档位与模态声明。
- 使用订阅 OAuth 令牌调用 `https://api.openai.com/v1/responses`，固定以无状态事件流方式传输（`store: false`、`stream: true`），请求正文在原始 32 MiB 上限核对后经 zstd 压缩发送。
- 原生推理档位严格对照目录声明校验，默认不发送 `effort`，显式档位不做静默降级；拒绝订阅端点不支持的 `stop`、`temperature` 和 `maxTokens` 参数。
- 工具定义与回放统一限定在 `mydsh` 命名空间下，未知命名空间直接拒绝。
- 当目录声明支持 `image` 模态时接受用户与工具消息中的图片附件；图片由附件服务复核摘要、尺寸与媒体类型，按原始顺序展开为数据 URL，发送前按每次引用累计 Base64 体积核对 32 MiB 上限，已卸载图片仅保留文本占位。
- 仅在收到有效 `response.completed` 事件且全部输出条目完整闭合后提交结果；终结事件 `output` 为空数组时以已完成的 `response.output_item.done` 为准，非空时逐条核对一致性。响应省略 `Content-Type` 时仍由事件解析器校验合法性。
- 私有回放通过 `ReplayEnvelope` 保留加密推理内容、原生压缩检查点、条目标识与消息阶段；切换账号或模型时不重放旧密文，公开会话历史与实时事件帧统一剔除私有回放字段。
- 令牌刷新在凭据提供方锁内串行执行，401 响应最多自动刷新重试一次；永久授权失效会清除本机令牌，临时网络故障保留既有凭据。
- 仅对明确的临时传输失败、断流、超时及临时服务端错误执行最多 5 次可取消退避重试并尊重 `Retry-After`；额度超限、资格限制、权限错误、证书异常与无明确临时原因的 429 不自动重试。所有对外错误信息均脱敏当前请求令牌。

## 原生压缩与用量提示

- 配套的 [`@mydsh/compaction-chatgpt`](../../compaction/compaction-chatgpt/README.md) 按会话为普通请求启用 `context_management` 原生压缩，下一次同账号同模型请求自动从最新压缩检查点继续，本地原始会话日志保持完整。
- 首次成功连接订阅后提示一次用量说明并持久化确认标记；剩余额度与限额请在 `https://chatgpt.com/settings/usage` 查看，客户端不臆测余额与重置周期。

## 本机凭据隔离边界

- MyDSH 文件后端拒绝模型文件工具读取私有配置目录及其符号链接目标；macOS 派生子进程额外通过 Seatbelt 阻止读写该目录及 Apple Events 转交，完全访问模式同样保留该限制。
- 受信任原生扩展、外部进程、用户自行复制的凭据文件以及并发路径替换不属于本包隔离范围；Windows 端尚未提供同等子进程读取隔离。

## 验证命令

```sh
npm run test -- tests/chatgpt-provider.spec.mjs tests/chatgpt-images.spec.mjs tests/chatgpt-compaction.spec.mjs tests/gpt-coding-preset.spec.mjs tests/model-error-reporting.spec.mjs tests/compaction-safety.spec.mjs
npm run typecheck
npm run build
npm run verify:standalone
```

## 协议参考

核对自 OpenAI SIWC 官方文档（注册与登录、账号与会话、模型与推理、接口限制、错误恢复）。
