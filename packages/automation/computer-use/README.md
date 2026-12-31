# @mydsh/computer-use

MyDSH 后台 `utilityProcess` 系统级桌面操控（Computer Use）工具包，向主会话 Agent 提供 8 个受控工具（状态查询、截图、窗口聚焦、点击、拖拽、滚动、文本输入与快捷键），支持 macOS 与 Windows 双端原生执行。

## 职责与安全边界

- 原生截屏、无障碍控件枚举、坐标归一与还原、防自锁过滤及全局急停均由 Electron 主进程持有，本包仅经 `ctx.mydshAutomationSystem` 桥接调用。
- 严格执行主会话鉴权、串行执行队列、`capture_id` 跨应用归属绑定、`window_id`/`pid` 一致性校验、按应用会话授权或每步强制确认，以及急停和会话释放后的即时撤权。
- 桌面截图通过 `ctx.attachments` 以多模态图片附件块返回，并将不可信无障碍控件文本置于明确隔离边界内。
