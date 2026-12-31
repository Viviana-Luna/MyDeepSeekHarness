/**
 * 全仓安全基线与多模块稳定性回归测试：
 * 覆盖私有凭据目录隔离（H-01）、SSH 只读命令防绕过（H-02）、本地预览 CSP 与敏感文件拦截（H-04）、
 * Remote 命名空间白名单（M-01）、更新安装前 SHA-256 复核（M-04）、GitHub 远端与 SHA 校验（M-05）、
 * 聊天附件路径守卫、ACP 文件夹回放还原以及对话行纯图推理保活。
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildAcpFolderPromptBlocks,
  normalizeAcpFolderAttachments,
} from '../packages/acp/client/src/media-extractor.ts'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import { normalizeSessionUpdate } from '../packages/acp/client/src/update-normalizer.ts'
import { classifySshCommand } from '../packages/connections/ssh/src/command-classifier.ts'
import { assertSafeAttachedFolderPath } from '../src/main/attachments/chat-asset-security.ts'
import {
  installBrowserPreviewProtocol,
  resolvePreviewFile,
} from '../src/main/browser/browser-preview.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'
import { isPermittedRemoteEndpoint } from '../src/main/runtime/remote-controller.ts'
import { verifyRegularFileSha256 } from '../src/main/updates/update-downloader.ts'
import { buildVisibleConversationRows } from '../src/renderer/src/features/conversation/conversation-rows.ts'
import {
  isValidGitHubSha,
  normalizeGitHubHost,
  parseGitHubRemoteUrl,
} from '../src/shared/github.ts'
import type { ConversationProjectionItem } from '../src/shared/session-projection.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('H-01 与 M-01：私有凭据目录全方法隔离与 Remote 命名空间白名单', () => {
  it('privatePathGuard 与 privateFileSystem 拦截 connection-secrets 与 cache/updates 的读写删移', async () => {
    const privateFilesUrl = pathToFileURL(resolve('packages/runtime/private-files.mjs')).href
    const { privateFileSystem, privatePathGuard } = (await import(privateFilesUrl)) as {
      privatePathGuard: (roots: string | readonly string[]) => (candidate: string) => void
      privateFileSystem: <T extends new () => Record<string, unknown>>(
        base: T,
        roots: string | readonly string[],
      ) => T
    }
    const root = makeTempDir('mydsh-priv-')
    const configDir = join(root, 'config')
    const secretsDir = join(root, 'userData', 'connection-secrets')
    const updatesDir = join(root, 'cache', 'updates')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(secretsDir, { recursive: true })
    mkdirSync(updatesDir, { recursive: true })
    const secretKey = join(secretsDir, 'secret.key')
    const installer = join(updatesDir, 'mydsh.dmg')
    writeFileSync(secretKey, 'super-secret-32-byte-master-key!')
    writeFileSync(installer, 'installer')

    const guard = privatePathGuard([configDir, secretsDir, updatesDir])
    expect(() => guard(secretKey)).toThrow(/私有配置/u)
    expect(() => guard(installer)).toThrow(/私有配置/u)

    class MockBaseFs {
      async resolve(path: string) {
        return { targetKey: path }
      }
      async readText(_target: unknown) {
        return 'ok'
      }
      async *streamText(_target: unknown) {
        yield 'ok'
      }
      async readBytes(_target: unknown) {
        return new Uint8Array()
      }
      async readByteRange(_target: unknown) {
        return new Uint8Array()
      }
      async listDir(_target: unknown) {
        return []
      }
      async writeText(_target: unknown, _content?: unknown) {}
      async writeBytes(_target: unknown, _bytes?: unknown) {}
      async editText(_target: unknown, _ops?: unknown) {}
      async patchText(_target: unknown, _ops?: unknown) {}
      async deleteFile(_target: unknown) {}
      async moveFile(_from: unknown, _to: unknown) {}
    }
    const WrappedFs = privateFileSystem(
      MockBaseFs as unknown as new () => Record<string, unknown>,
      [configDir, secretsDir, updatesDir],
    )
    const wrapped = new WrappedFs() as unknown as MockBaseFs
    await expect(wrapped.readBytes({ targetKey: secretKey })).rejects.toThrow(/私有配置/u)
    await expect(wrapped.writeBytes({ targetKey: installer }, new Uint8Array([1]))).rejects.toThrow(
      /私有配置/u,
    )
    await expect(wrapped.patchText({ targetKey: secretKey }, [])).rejects.toThrow(/私有配置/u)
    await expect(wrapped.deleteFile({ targetKey: secretKey })).rejects.toThrow(/私有配置/u)
    await expect(wrapped.moveFile({ targetKey: root }, { targetKey: installer })).rejects.toThrow(
      /私有配置/u,
    )
  })

  it('Remote 网关拒绝未授权核心命名空间与 mydshSkills/mydshMcpRemote，放行合法插件与白名单域', () => {
    for (const allowed of [
      'mydshSsh/list',
      'mydshDatabase/list',
      'mydshAcp/list',
      'session/list',
      'session/follow',
      'fileUploads/upload',
      'chatgpt/status',
      'chatgpt/connect',
      'workspaceFiles/list',
    ]) {
      expect(isPermittedRemoteEndpoint(allowed), allowed).toBe(true)
    }

    for (const blocked of [
      'mydshSkills/list',
      'mydshMcpRemote/save',
      'mydshPlugins/install',
      'settings/update',
      'credentials/read',
      'workspace/delete',
      'llm/discover',
      'session/delete',
      'fileUploads/read',
      'chatgpt/unknownAction',
    ]) {
      expect(isPermittedRemoteEndpoint(blocked), blocked).toBe(false)
    }
  })
})

describe('H-02：SSH 只读命令分类器防参数逃逸与敏感凭据拦截', () => {
  it('拦截 rg --pre、ack --pager、find -fprint0、env/printenv 与 kubectl get secrets', () => {
    const blockedReadonly = [
      'rg --pre sh pattern /srv/app',
      'rg --pre=sh pattern /srv/app',
      'rg --hostname-bin /tmp/evil pattern /srv/app',
      'ack --pager="sh -c id" foo /srv/app',
      'ag foo /srv/app',
      'find /srv/app -fprint0 /tmp/pwned',
      'printenv',
      'env',
      'kubectl get secrets -n prod',
      'kubectl get secret/db-credentials',
      'kubectl get pods,secrets',
      'kubectl describe secret app-token',
      'kubectl get --raw /api/v1/secrets',
    ]
    for (const cmd of blockedReadonly) {
      expect(classifySshCommand(cmd).category, cmd).not.toBe('readonly')
    }
    // 普通只读 rg 与 kubectl get pods 保持免审批只读
    expect(classifySshCommand('rg "TODO" /srv/app').category).toBe('readonly')
    expect(classifySshCommand('kubectl get pods -n prod').category).toBe('readonly')
    // 引号与多余斜杠绕过 /etc/shadow 仍触发硬拦截
    expect(classifySshCommand("cat /etc/'shadow'").category).toBe('forbidden')
    expect(classifySshCommand('cat /etc//shadow').category).toBe('forbidden')
  })
})

describe('H-04：本地预览协议严格 CSP 与敏感点文件拦截', () => {
  it('对 HTML 下发严格防外传 CSP，并拒绝读取 .env、.git/config 与私钥文件', async () => {
    const root = makeTempDir('mydsh-preview-sec-')
    const projectId = '0123456789abcdef01234567'
    mkdirSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, 'index.html'), '<h1>Demo</h1>')
    writeFileSync(join(root, '.env'), 'API_KEY=secret')
    writeFileSync(join(root, '.env.local'), 'API_KEY=secret2')
    writeFileSync(join(root, '.git', 'config'), '[core]')
    writeFileSync(join(root, 'private.pem'), 'PRIVATE KEY')

    await expect(resolvePreviewFile(() => root, projectId, '.env')).rejects.toThrow(/敏感/u)
    await expect(resolvePreviewFile(() => root, projectId, '.env.local')).rejects.toThrow(/敏感/u)
    await expect(resolvePreviewFile(() => root, projectId, '.git/config')).rejects.toThrow(/敏感/u)
    await expect(resolvePreviewFile(() => root, projectId, 'private.pem')).rejects.toThrow(/敏感/u)

    let registeredHandler: ((request: Request) => Promise<Response>) | undefined
    const fakeSession = Object.assign(new EventEmitter(), {
      protocol: {
        handle: (_scheme: string, handler: (request: Request) => Promise<Response>) => {
          registeredHandler = handler
        },
        unhandle: vi.fn(),
      },
    }) as unknown as Electron.Session

    const controller = installBrowserPreviewProtocol({
      browserSession: fakeSession,
      resolveProjectDirectory: () => root,
    })
    controller.authorize(projectId)
    try {
      const htmlRes = await registeredHandler!(
        new Request(`mydsh-preview://${projectId}/index.html`),
      )
      expect(htmlRes.status).toBe(200)
      const csp = htmlRes.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("connect-src 'self'")
      expect(csp).toContain("frame-ancestors 'none'")
      expect(csp).toContain("object-src 'none'")

      const envRes = await registeredHandler!(new Request(`mydsh-preview://${projectId}/.env`))
      expect(envRes.status).toBe(404)
    } finally {
      controller.dispose()
    }
  })
})

describe('M-04 与 M-05：更新安装包复核 SHA-256 与 GitHub 严格解析', () => {
  it('安装前重算 SHA-256 能够拦截落盘后被篡改的更新包', async () => {
    const dir = makeTempDir('mydsh-upd-verify-')
    const filePath = join(dir, 'mydsh-macOS-arm64-0.2.0.dmg')
    const original = Buffer.from('trusted-installer-bytes')
    const expectedHash = createHash('sha256').update(original).digest('hex')
    writeFileSync(filePath, original)

    const ok = await verifyRegularFileSha256(filePath, expectedHash, original.byteLength)
    expect(ok.sha256).toBe(expectedHash)

    writeFileSync(filePath, Buffer.from('tampered-installer-byte'))
    await expect(
      verifyRegularFileSha256(filePath, expectedHash, original.byteLength),
    ).rejects.toThrow(/SHA-256 复核失败/u)
  })

  it('GitHub 远端解析拒绝 ./..、纯 IPv4 与仿冒含 github 域名，并校验十六进制 SHA', () => {
    expect(parseGitHubRemoteUrl('https://github.com/../secret.git')).toBeNull()
    expect(parseGitHubRemoteUrl('https://github.com/org/..')).toBeNull()
    expect(parseGitHubRemoteUrl('https://evil-github.example.com/org/repo.git')).toBeNull()
    expect(parseGitHubRemoteUrl('https://127.0.0.1/org/repo.git')).toBeNull()
    expect(() => normalizeGitHubHost('127.0.0.1')).toThrow(/域名格式无效/u)

    expect(isValidGitHubSha('deadbeef1234')).toBe(true)
    expect(isValidGitHubSha('../pulls/1')).toBe(false)
    expect(isValidGitHubSha('xyz12345')).toBe(false)
  })
})

describe('路径守卫、ACP 文件夹回放还原与纯图推理保活', () => {
  it('拒绝 UNC 路径、敏感目录祖先与未对齐 fileUri 的附加文件夹，并支持 8 个 ACP 工具域', () => {
    const root = makeTempDir('mydsh-folder-sec-')
    const mydshHome = join(root, '.mydsh')
    const secrets = join(root, 'userData', 'connection-secrets')
    mkdirSync(mydshHome, { recursive: true })
    mkdirSync(secrets, { recursive: true })
    expect(() => assertSafeAttachedFolderPath('\\\\server\\share\\dir', mydshHome)).toThrow(
      /网络共享|设备路径/u,
    )
    expect(() => assertSafeAttachedFolderPath(root, mydshHome, secrets)).toThrow(/敏感|系统|凭据/u)

    const okDir = join(root, 'safe-docs')
    mkdirSync(okDir, { recursive: true })
    const validUri = pathToFileURL(okDir).href
    expect(() =>
      normalizeAcpFolderAttachments([
        {
          id: 'f1',
          name: 'safe-docs',
          path: okDir,
          fileUri: 'file://evil.example/share/safe-docs',
          entryCount: 0,
          truncated: false,
          treeSummary: '',
        },
      ]),
    ).toThrow(/无效/u)
    expect(
      normalizeAcpFolderAttachments([
        {
          id: 'f1',
          name: 'safe-docs',
          path: okDir,
          fileUri: validUri,
          entryCount: 0,
          truncated: false,
          treeSummary: '',
        },
      ]),
    ).toHaveLength(1)

    expect(() =>
      checkAcpArguments('saveProfile', {
        request: {
          id: null,
          revision: null,
          name: 'All Domains',
          command: 'agy',
          args: ['acp'],
          sandbox: true,
          disabled: false,
          defaultDomains: [
            'database',
            'ssh',
            'browser',
            'computer',
            'sessions',
            'subagents',
            'github',
            'media',
          ],
        },
      }),
    ).not.toThrow()
  })

  it('ACP user_message_chunk 回放剥离 <attached_folder> XML 块并忽略目录占位文件卡片', () => {
    const dir = makeTempDir('mydsh-acp-replay-')
    const blocks = buildAcpFolderPromptBlocks([
      {
        id: 'folder-1',
        name: 'design-assets',
        path: dir,
        fileUri: pathToFileURL(dir).href,
        entryCount: 3,
        truncated: false,
        treeSummary: 'a.png\nb.png',
      },
    ])
    const normalized = normalizeSessionUpdate({
      sessionUpdate: 'user_message_chunk',
      content: [{ type: 'text', text: '请查看目录' }, ...blocks],
    })
    expect(normalized.kind).toBe('user-chunk')
    if (normalized.kind === 'user-chunk') {
      expect(normalized.text).toBe('请查看目录')
      expect(normalized.files).toBeUndefined()
      expect(normalized.folders).toEqual([
        { name: 'design-assets', entryCount: 3, truncated: false },
      ])
    }
    const timeline = new AcpTimelineStore(() => {})
    if (normalized.kind === 'user-chunk') {
      timeline.appendUserChunk(
        normalized.text,
        normalized.images,
        normalized.files,
        normalized.folders,
      )
    }
    const items = timeline.snapshot()
    expect(items[0]?.kind).toBe('user')
    if (items[0]?.kind === 'user') {
      expect(items[0].folders).toEqual([{ name: 'design-assets', entryCount: 3, truncated: false }])
    }
  })

  it('助手消息仅含思考块与图片时仍保留图片行，不因缺少正文块而丢图', () => {
    const items: ConversationProjectionItem[] = [
      {
        type: 'assistant',
        seq: 2,
        latestSeq: 2,
        step: 0,
        turn: 1,
        time: 1000,
        status: 'settled',
        text: '',
        blocks: [{ type: 'reasoning', index: 0, text: '先构思构图', complete: true }],
        images: [
          {
            attachmentId: 'att-img-1',
            name: 'poster.png',
            mediaType: 'image/png',
            width: 512,
            height: 512,
            bytes: 1234,
          },
        ],
      },
    ]
    const rows = buildVisibleConversationRows(items, new Map(), new Set())
    expect(rows.some(row => row.kind === 'assistant-reasoning')).toBe(true)
    expect(rows.some(row => row.kind === 'assistant-text' && row.isFinalTextSegment)).toBe(true)
  })
})
