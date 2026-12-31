# 数据库工作区与模型数据库工具

`@mydsh/database` 在后台 `utilityProcess` 中统一管理 MySQL、MariaDB、PostgreSQL 与 SQLite 连接：通过 `mydshDatabase` Remote/Typert 契约向当前 macOS / Windows 桌面窗口提供连接管理、连通性测试、结构浏览、分页预览与只读 `SELECT`；同包子路径 `@mydsh/database/tools` 由 `@mydsh/cli-bridge` 在隔离作用域内装配，经 `mydsh db` 向模型开放受策略与用户确认约束的读写及 DDL 能力。

## 凭据、通道与平台边界

- **连接配置与凭据**：网络型数据库连接元信息与加密密码信封原子保存在同一条 `CredentialProvider` 记录中，公开状态仅返回 `credentialConfigured` 标记，不向前端、日志或模型暴露明文与密文。SQLite 本地文件连接不保存密码，严格校验绝对路径、普通文件权限，并拒绝 URI、内存库、WAL/SHM/Journal 临时文件及 MyDSH 私有目录逃逸。
- **传输保护**：MySQL/MariaDB 与 PostgreSQL 均支持严格 TLS（强制 `checkServerIdentity` 校验证书 SAN，即使目标为 IP 地址）与引用已启用且已信任主机指纹的 SSH 隧道；入站网络流统一施加 8 MiB 硬上限，并在取消或超时时分别执行 MySQL `KILL QUERY`、PostgreSQL `pg_cancel_backend` 或 SQLite 子进程 `SIGKILL`。
- **手动工作区浏览**：桌面手写查询限制在单条只读 `SELECT` 安全子集（最多 500 行 / 2 MiB、单值 256 KiB、20 秒超时），并在只读事务或 `PRAGMA query_only = ON` 下执行。

## 模型访问策略与权限档位

- 每个连接默认关闭 `agentAccess`；开启后可在「数据库」模式配置 `readonly`、`readwrite` 或 `full` 档位，并按需附加最多 200 条 `库名.表名` / `库名.*` 覆盖规则。表级规则只能在档位上限内进一步收窄，最终权限仍受底层数据库账号约束。
- 每次执行前复核连接修订版本与关联 SSH 节点指纹，避免等待用户确认期间出现配置漂移。PostgreSQL 带有表级规则时限定在连接默认物理库内，跨物理库变更始终逐次单独确认。

## 模型工具与授权流程

- `database_connections_list`：分页列出已启用、凭据完整且开放模型访问的连接摘要、脱敏策略和当前会话临时提权状态，不弹窗。
- `database_schema`：按固定元数据模板读取 `databases`、`schemas`、`tables`、`columns` 与 `indexes`，结果经 SQL 与内存双重权限过滤；表级规则拒绝时可申请本次或本会话读取提权，系统库与模板库始终硬拒绝。
- `database_query`：支持 `sql`、`queries` 与分号脚本（最多 20 条同类语句，禁止读写混合）。无表级规则时走完整 SQL 路径，支持子查询、CTE、UNION、窗口函数及 DML/DDL；配置表级规则时解析目标库表并按表鉴权。读取在只读事务执行，写入和 DDL 转入确认与提权流程。
- `database_mutate`：批量执行 1 至 50 条业务表 DML 与库/表/索引/视图 DDL（传输层保持单语句模式）。MySQL/MariaDB 纯 DML 在单事务内自动回滚、含 DDL 时顺序执行并提示隐式提交；PostgreSQL 与 SQLite 全程单事务自动回滚。

会话级临时提权仅驻留内存并绑定当前主 Agent 实例、连接版本、SSH 依赖及 PostgreSQL 物理库；配置变更、SSH 指纹更新或会话销毁后立即失效。

## 必须逐次确认的高危变更

即便当前会话已获得变更授权或完整访问提权，以下语句仍必须每次单独确认，确认卡片不提供「本次会话允许」选项：

- `CREATE DATABASE`、`ALTER DATABASE`、`DROP DATABASE`（含 `SCHEMA` 写法）；
- `DROP TABLE`、`DROP VIEW`、`TRUNCATE`；
- 缺少顶层 `WHERE` 条件的 `DELETE` 与 `UPDATE`（含 `WITH ... UPDATE/DELETE`）。

变更工具返回的 `authorization` 字段标明本次放行来源：`approved-once`、`approved-session`、`elevated-once`、`elevated-session` 或 `session-reused`；`database_connections_list` 的 `session_elevation` 仅反映当前会话有效的临时提权，与静态 `agent_access` 相互独立。
