/**
 * 原生会话归档、永久删除与会话级附加只读参考目录远程服务：
 * 仅经主进程白名单进入，随会话生命周期释放登记的只读参考目录，绝不放松沙箱写入边界。
 * 运行在后台 Runtime；由 Cordis `ctx.effect()` 持有所有只读目录注销句柄并在停用时完整清理。
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-api-session-controller'
import '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-workspace'

const MAX_ATTACHED_FOLDERS_PER_SESSION = 32

interface SessionFolderBucket {
  readonly session: object
  readonly disposers: Map<string, () => void>
}

/** 归档会话的破坏性操作与会话级只读目录登记仅经主进程白名单进入，不直接访问运行时内部索引。 */
export class MydshSessionsRemote extends TypertRemoteService {
  static inject = ['typert', 'sessionController', 'workspaceRegistry', 'sessions', 'sandboxPolicy']
  private readonly attachedFolderDisposers = new Map<string, SessionFolderBucket>()

  constructor(ctx: Context) {
    super(ctx, 'mydshSessions')
    ctx.effect(() => () => {
      for (const bucket of this.attachedFolderDisposers.values()) {
        for (const dispose of bucket.disposers.values()) dispose()
      }
      this.attachedFolderDisposers.clear()
    })
  }

  /** 归档指定原生会话并释放其登记的会话级附加只读参考目录。 */
  @Remote
  async archiveSession(sessionId: string): Promise<{ archivedSessionIds: string[] }> {
    if (!sessionId || sessionId.length > 512) throw new Error('会话标识无效')
    this.releaseAttachedFolders(sessionId)
    await this.ctx.sessionController.archiveSession(SessionId(sessionId))
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /** 永久删除已归档的原生会话并清理其附加只读目录注销句柄。 */
  @Remote
  async deleteArchivedSession(sessionId: string): Promise<{ archivedSessionIds: string[] }> {
    if (!sessionId || sessionId.length > 512) throw new Error('会话标识无效')
    this.releaseAttachedFolders(sessionId)
    await this.ctx.sessionController.deleteArchivedSession(SessionId(sessionId))
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /** 为指定活动会话登记受控只读参考目录（仅加入 `sandboxPolicy.registerReadOnlyRoot`）。 */
  @Remote
  registerAttachedFolders(
    sessionId: string,
    directories: readonly string[],
  ): { readonly registered: number } {
    if (!sessionId || sessionId.length > 512) throw new Error('会话标识无效')
    if (!Array.isArray(directories) || directories.length > 8) {
      throw new Error('附加只读目录列表无效')
    }
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) return { registered: 0 }
    let bucket = this.attachedFolderDisposers.get(sessionId)
    // 会话重载后实例引用变化，先释放旧实例句柄再重新绑定，避免跨实例残留且跳过新会话登记。
    if (bucket !== undefined && bucket.session !== session) {
      this.releaseAttachedFolders(sessionId)
      bucket = undefined
    }
    if (bucket === undefined) {
      bucket = { session, disposers: new Map() }
      this.attachedFolderDisposers.set(sessionId, bucket)
    }
    let registered = 0
    for (const raw of directories) {
      if (
        typeof raw !== 'string' ||
        !raw ||
        raw.length > 4_096 ||
        raw.includes('\0') ||
        /^(?:\\\\|\/\/)/u.test(raw) ||
        !isAbsolute(raw)
      ) {
        continue
      }
      try {
        const canonical = realpathSync.native(raw)
        if (!statSync(canonical).isDirectory()) continue
        if (!bucket.disposers.has(canonical)) {
          if (bucket.disposers.size >= MAX_ATTACHED_FOLDERS_PER_SESSION) break
          bucket.disposers.set(
            canonical,
            this.ctx.sandboxPolicy.registerReadOnlyRoot(session, canonical),
          )
        }
        registered += 1
      } catch {
        // 忽略已失效或不可访问的目录路径。
      }
    }
    return { registered }
  }

  private releaseAttachedFolders(sessionId: string): void {
    const bucket = this.attachedFolderDisposers.get(sessionId)
    if (!bucket) return
    for (const dispose of bucket.disposers.values()) dispose()
    this.attachedFolderDisposers.delete(sessionId)
  }
}
