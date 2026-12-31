# 会话连接授权与有界输出协调

`@mydsh/connection-access` 运行在 MyDSH 后台 Runtime，负责维护当前 Runtime 生命周期内各主会话对连接写操作的临时授权状态、执行租约与并发串行队列，并提供连接工具共用的分页与输出字节预算工具。

所有授权仅驻留内存，不写入磁盘，也不会从历史会话日志恢复；本模块不保存任何连接配置、密码或远端返回数据。

## 核心能力

- **主会话身份守卫（`assertMainAgent`）**：校验调用方为当前活跃的主会话 Agent，拒绝子 Agent、已归档会话及已释放实例。
- **会话级写入同意（`grantSessionConsent` / `hasSessionConsent` / `listSessionConsents`）**：将同意精确绑定到会话、Agent 根实例、连接版本号及所依赖的 SSH 版本与主机指纹；会话结束、归档、Agent 重建、连接或依赖变更及 Runtime 退出时立即撤销。
- **受撤销信号保护的执行租约（`acquireLease` / `assertLease` / `releaseLease`）**：签发进程内不可伪造且深度冻结的租约对象，同时覆盖一次性操作租约与会话级持续授权。
- **同连接串行队列（`serializeForConnection`）**：保证同一会话针对同一连接的并发变更申请按到达顺序排队；等待中请求被取消时立刻退出，但不会让后续请求越过仍在执行的前驱。
- **有界分页与脱敏输出（`@mydsh/connection-access/output`）**：将工具返回体限制在 48 KiB 预算内，签发绑定查询范围的游标，并在异常边界截断过长错误文本。

数据库工具与策略说明见 [数据库插件说明](../database/README.md)，SSH 工具与策略说明见 [SSH 插件说明](../ssh/README.md)。
