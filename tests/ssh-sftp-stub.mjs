/**
 * SSH Agent 集成测试专用本地 SFTP 子系统桩（运行在 Vitest Node 进程）：
 * 将 ssh2 会话的 SFTP 请求（REALPATH/STAT/OPENDIR/READDIR/OPEN/READ/WRITE/RENAME/REMOVE/CLOSE）
 * 映射到测试临时目录，并在句柄关闭或子系统断开时回收打开的文件描述符。
 */
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, posix, relative, sep } from 'node:path'

function formatSftpAttrs(stats) {
  return {
    mode: stats.mode,
    uid: stats.uid ?? 0,
    gid: stats.gid ?? 0,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  }
}

function translateOpenFlags(flags, openMode) {
  const wantsWrite = (flags & openMode.WRITE) !== 0
  const wantsCreate = (flags & openMode.CREAT) !== 0
  const wantsTrunc = (flags & openMode.TRUNC) !== 0
  if (wantsWrite && wantsCreate && wantsTrunc) return 'w'
  if (wantsWrite && wantsCreate) return 'w+'
  return wantsWrite ? 'r+' : 'r'
}

function createPathMapper(rootDir, remoteRoot) {
  return {
    toLocal(remotePath) {
      if (remotePath === '.') return rootDir
      const segments = posix.normalize(remotePath).replace(/^\/+/u, '').split('/').filter(Boolean)
      return join(remoteRoot, ...segments)
    },
    toRemote(localPath) {
      const rel = relative(remoteRoot, localPath)
      return rel === '' ? '/' : `/${rel.split(sep).join('/')}`
    },
  }
}

function createHandleRegistry() {
  const entries = new Map()
  let sequence = 1

  return {
    allocate(record) {
      const token = Buffer.alloc(4)
      token.writeUInt32BE(sequence, 0)
      sequence += 1
      entries.set(token.toString('hex'), record)
      return token
    },
    get(token) {
      return entries.get(token.toString('hex'))
    },
    release(token) {
      const key = token.toString('hex')
      const record = entries.get(key)
      if (record?.kind === 'file') closeSync(record.fd)
      entries.delete(key)
    },
    releaseAll() {
      for (const record of entries.values()) {
        if (record.kind === 'file') closeSync(record.fd)
      }
      entries.clear()
    },
  }
}

function bindDirectoryOps(sftp, ctx) {
  const { mapper, registry, STATUS_CODE } = ctx

  sftp.on('REALPATH', (reqId, remotePath) => {
    try {
      const resolvedLocal = realpathSync(mapper.toLocal(remotePath))
      const mappedRemote = mapper.toRemote(resolvedLocal)
      sftp.name(reqId, [
        {
          filename: mappedRemote,
          longname: mappedRemote,
          attrs: formatSftpAttrs(statSync(resolvedLocal)),
        },
      ])
    } catch {
      sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
    }
  })

  const replyStat = (reqId, remotePath) => {
    try {
      sftp.attrs(reqId, formatSftpAttrs(statSync(mapper.toLocal(remotePath))))
    } catch {
      sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
    }
  }
  sftp.on('STAT', replyStat)
  sftp.on('LSTAT', replyStat)

  sftp.on('OPENDIR', (reqId, remotePath) => {
    try {
      const localDir = mapper.toLocal(remotePath)
      const handle = registry.allocate({
        kind: 'dir',
        dir: localDir,
        names: readdirSync(localDir),
        emitted: false,
      })
      sftp.handle(reqId, handle)
    } catch {
      sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
    }
  })

  sftp.on('READDIR', (reqId, handleBuf) => {
    const entry = registry.get(handleBuf)
    if (!entry || entry.kind !== 'dir' || entry.emitted) {
      sftp.status(reqId, STATUS_CODE.EOF)
      return
    }
    entry.emitted = true
    const items = entry.names.map(name => ({
      filename: name,
      longname: name,
      attrs: formatSftpAttrs(statSync(join(entry.dir, name))),
    }))
    sftp.name(reqId, items)
  })
}

function bindFileOps(sftp, ctx) {
  const { mapper, registry, STATUS_CODE, OPEN_MODE } = ctx

  sftp.on('OPEN', (reqId, remotePath, flags) => {
    try {
      const fd = openSync(mapper.toLocal(remotePath), translateOpenFlags(flags, OPEN_MODE))
      sftp.handle(reqId, registry.allocate({ kind: 'file', fd }))
    } catch {
      sftp.status(reqId, STATUS_CODE.FAILURE)
    }
  })

  sftp.on('FSTAT', (reqId, handleBuf) => {
    const entry = registry.get(handleBuf)
    if (!entry || entry.kind !== 'file') {
      sftp.status(reqId, STATUS_CODE.FAILURE)
      return
    }
    sftp.attrs(reqId, formatSftpAttrs(fstatSync(entry.fd)))
  })

  sftp.on('READ', (reqId, handleBuf, offset, length) => {
    const entry = registry.get(handleBuf)
    if (!entry || entry.kind !== 'file') {
      sftp.status(reqId, STATUS_CODE.FAILURE)
      return
    }
    const chunk = Buffer.alloc(length)
    const readCount = readSync(entry.fd, chunk, 0, length, offset)
    if (readCount === 0) sftp.status(reqId, STATUS_CODE.EOF)
    else sftp.data(reqId, chunk.subarray(0, readCount))
  })

  sftp.on('WRITE', (reqId, handleBuf, offset, data) => {
    const entry = registry.get(handleBuf)
    if (!entry || entry.kind !== 'file') {
      sftp.status(reqId, STATUS_CODE.FAILURE)
      return
    }
    writeSync(entry.fd, data, 0, data.length, offset)
    sftp.status(reqId, STATUS_CODE.OK)
  })

  sftp.on('SETSTAT', reqId => {
    sftp.status(reqId, STATUS_CODE.OK)
  })

  sftp.on('RENAME', (reqId, sourcePath, targetPath) => {
    try {
      renameSync(mapper.toLocal(sourcePath), mapper.toLocal(targetPath))
      sftp.status(reqId, STATUS_CODE.OK)
    } catch {
      sftp.status(reqId, STATUS_CODE.FAILURE)
    }
  })

  sftp.on('REMOVE', (reqId, remotePath) => {
    try {
      unlinkSync(mapper.toLocal(remotePath))
      sftp.status(reqId, STATUS_CODE.OK)
    } catch {
      sftp.status(reqId, STATUS_CODE.FAILURE)
    }
  })

  sftp.on('CLOSE', (reqId, handleBuf) => {
    registry.release(handleBuf)
    sftp.status(reqId, STATUS_CODE.OK)
  })
}

/**
 * 将 ssh2 会话上的 SFTP 子系统绑定到本地临时目录，并把远端 POSIX 绝对路径（如 `/app`）映射到底层文件系统。
 * 当 SFTP 流关闭时自动释放所有尚未显式关闭的本地文件描述符。
 * @param {object} session ssh2 会话实例
 * @param {string} rootDir SFTP 默认相对目录 `.` 对应的本地路径
 * @param {string} remoteRoot 远端根路径 `/` 对应的本地目录
 * @param {{ STATUS_CODE: Record<string, number>, OPEN_MODE: Record<string, number> }} sftpConstants ssh2 SFTP 常量表
 */
export function attachSftpSubsystem(session, rootDir, remoteRoot, sftpConstants) {
  session.on('sftp', accept => {
    const sftp = accept()
    const registry = createHandleRegistry()
    const ctx = {
      ...sftpConstants,
      mapper: createPathMapper(rootDir, remoteRoot),
      registry,
    }

    bindDirectoryOps(sftp, ctx)
    bindFileOps(sftp, ctx)
    sftp.once('close', () => registry.releaseAll())
  })
}
