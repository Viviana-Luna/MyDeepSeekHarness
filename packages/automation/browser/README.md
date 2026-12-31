# @mydsh/browser-automation

MyDSH 后台 `utilityProcess` 浏览器自动化工具包，向主会话 Agent 提供 12 个基于统一 CDP 契约的浏览器操控工具，同时覆盖内置隔离 `WebContentsView` 与外置本机 Chrome/Edge。

## 职责与安全边界

- 所有真实浏览器实例、CDP 会话、导航拦截与全局急停均由 Electron 主进程持有，本包仅经 `ctx.mydshAutomationSystem` 受控桥发起调用。
- 强制执行主会话隔离、URL 协议与凭据检查、域名白黑名单与跨源重定向逐跳复核、验证码/支付/密码框人工接管，以及会话结束或急停后的内存授权自动撤销。
- 截图二进制内容经 `ctx.attachments` 持久化并以标准多模态图片附件块返回，不把 base64 载荷写入会话日志。
