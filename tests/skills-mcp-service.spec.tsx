/**
 * 宿主级 Skills 引擎与全通道 MCP 客户端后端测试：覆盖 Skills 扫描/优先级覆盖/停用过滤/安全预览/本地导入、
 * `mcpServers` JSON 敏感字段剥离、MCP 配置与 `credentials.yaml` 凭据隔离、
 * 原生 stdio 与纯出站 Streamable HTTP 客户端挂载与回收，以及外部 ACP 能力过滤注入。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { serializeMcpServers } from '../packages/acp/client/src/client-session-ops.ts'
import { parseInitializeResult } from '../packages/acp/client/src/update-normalizer.ts'
import {
  ManagedSkillsManager,
  parseSkillMarkdownFrontmatter,
} from '../packages/desktop-services/src/skills-manager.ts'
import { MydshMcpService } from '../packages/mcp/mcp-client/src/index.ts'
import { isSensitiveMcpFieldKey, parseMcpServersJsonSnippet } from '../src/shared/skills-mcp.ts'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- 清理临时目录。
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('宿主级 Skills 引擎与全通道 MCP 客户端', () => {
  it('解析 SKILL.md、按优先级标注覆盖关系、持久化停用列表并实时过滤 SkillRegistry', async () => {
    const root = await createTempDir('mydsh-skills-')
    const dataDir = join(root, 'data')
    const configDir = join(root, 'config')
    const projectDir = join(root, 'repo')
    const importSrc = join(root, 'external-skill')
    await mkdir(join(projectDir, '.git'), { recursive: true })
    await mkdir(join(projectDir, '.dsh', 'skills', 'shared-skill'), { recursive: true })
    await mkdir(join(dataDir, 'skills', 'shared-skill'), { recursive: true })
    await mkdir(importSrc, { recursive: true })

    await writeFile(
      join(projectDir, '.dsh', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: 项目覆盖版本\n---\n项目正文内容',
      'utf8',
    )
    await writeFile(
      join(dataDir, 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: 用户默认版本\n---\n用户正文内容',
      'utf8',
    )
    await writeFile(
      join(importSrc, 'SKILL.md'),
      '---\nname: imported-demo\ndescription: 外部导入技能\n---\n导入正文',
      'utf8',
    )

    const frontmatter = parseSkillMarkdownFrontmatter(
      '---\nname: alpha-skill\ndescription: 描述文本\ndisable-model-invocation: true\nuser-invocable: true\n---\nbody',
    )
    expect(frontmatter).toMatchObject({
      name: 'alpha-skill',
      description: '描述文本',
      modelInvocable: false,
      userInvocable: true,
    })

    const desktopRequire = createRequire(
      join(process.cwd(), 'packages/desktop-services/package.json'),
    )
    const skillMod = (await import(
      pathToFileURL(desktopRequire.resolve('@deepseek-ai/dsh-skill')).href
    )) as {
      SkillRegistry: new (c: Context) => {
        register(skill: {
          name: string
          description: string
          source: string
          content: string
        }): () => void
        setDisabledNames(names: readonly string[]): void
        list(opts?: { includeDisabled?: boolean }): Promise<Array<{ name: string }>>
        get(name: string, opts?: { includeDisabled?: boolean }): Promise<unknown>
      }
    }
    const ctx = new Context()
    const registry = new skillMod.SkillRegistry(ctx)
    registry.register({
      name: 'shared-skill',
      description: '运行时测试技能',
      source: 'runtime',
      content: '正文',
    })
    const remote = new ManagedSkillsManager({
      dataDirectory: dataDir,
      configFilePath: join(configDir, 'skills.json'),
      onDisabledChanged: names => {
        registry.setDisabledNames(names)
      },
    })
    await remote.initialize()

    const listed = await remote.list(projectDir)
    const projectEntry = listed.skills.find(
      item => item.name === 'shared-skill' && item.source === 'project-dsh',
    )
    const userEntry = listed.skills.find(
      item => item.name === 'shared-skill' && item.source === 'user-dsh',
    )
    expect(projectEntry).toBeDefined()
    expect(projectEntry?.overriddenBy).toBeUndefined()
    expect(userEntry?.overriddenBy).toBe('项目 (.dsh)')

    // 只读预览受管目录成功，越界路径被拒绝。
    const detail = await remote.read(projectEntry!.path!, projectDir)
    expect(detail.content).toContain('项目正文内容')
    await expect(remote.read(join(root, 'outside.md'), projectDir)).rejects.toThrow()

    // 停用后立即从 SkillRegistry 默认视图过滤，includeDisabled 可见，且落盘至 skills.json。
    expect((await registry.list()).map(item => item.name)).toContain('shared-skill')
    await remote.setEnabled('shared-skill', false)
    expect((await registry.list()).map(item => item.name)).not.toContain('shared-skill')
    expect(await registry.get('shared-skill')).toBeUndefined()
    expect((await registry.list({ includeDisabled: true })).map(item => item.name)).toContain(
      'shared-skill',
    )
    const savedJson = JSON.parse(await readFile(join(configDir, 'skills.json'), 'utf8')) as {
      disabled: string[]
    }
    expect(savedJson.disabled).toEqual(['shared-skill'])

    // 本地导入文件夹至 ~/.mydsh/data/skills/<name>。
    const imported = await remote.importFolder(importSrc)
    expect(imported.name).toBe('imported-demo')
    expect(imported.source).toBe('user-dsh')
    expect(await readFile(join(dataDir, 'skills', 'imported-demo', 'SKILL.md'), 'utf8')).toContain(
      '导入正文',
    )

    await ctx.fiber.dispose()
  })

  it('mcpServers JSON 导入自动剥离敏感凭据，并完整驱动原生 stdio + 出站 HTTP MCP 客户端与 ACP 过滤注入', async () => {
    expect(isSensitiveMcpFieldKey('GITHUB_TOKEN')).toBe(true)
    expect(isSensitiveMcpFieldKey('Authorization')).toBe(true)
    expect(isSensitiveMcpFieldKey('LOG_LEVEL')).toBe(false)

    const imported = parseMcpServersJsonSnippet(
      JSON.stringify({
        mcpServers: {
          gh: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_secret_123', LOG_LEVEL: 'info' },
          },
          remote: {
            type: 'http',
            url: 'https://mcp.example.test/mcp',
            headers: { Authorization: 'Bearer top_secret', 'X-Client': 'mydsh' },
          },
        },
      }),
    )
    expect(imported).toHaveLength(2)
    expect(imported[0]).toMatchObject({
      name: 'gh',
      transport: 'stdio',
      env: { LOG_LEVEL: 'info' },
      secretEnv: { GITHUB_TOKEN: 'ghp_secret_123' },
    })
    expect(imported[1]).toMatchObject({
      name: 'remote',
      transport: 'http',
      headers: { 'X-Client': 'mydsh' },
      secretHeaders: { Authorization: 'Bearer top_secret' },
    })

    const root = await createTempDir('mydsh-mcp-')
    const configPath = join(root, 'mcp-servers.json')
    const secretStore = new Map<string, string>()
    const registeredTools = new Map<
      string,
      { execute: (args: unknown, exec: unknown) => Promise<unknown> }
    >()
    const registeredResources = new Map<string, unknown>()

    const ctx = new Context()
    ctx.provide('tools')
    ctx.set('tools', {
      register: (def: {
        name: string
        execute: (args: unknown, exec: unknown) => Promise<unknown>
      }) => {
        registeredTools.set(def.name, def)
        return () => {
          registeredTools.delete(def.name)
        }
      },
    } as never)
    ctx.provide('mcpResources')
    ctx.set('mcpResources', {
      register: (serverName: string, provider: unknown) => {
        registeredResources.set(serverName, provider)
        return () => {
          registeredResources.delete(serverName)
        }
      },
    } as never)
    ctx.provide('credentials')
    ctx.set('credentials', {
      set: async (ref: string, value: string) => {
        secretStore.set(ref, value)
      },
      unset: async (ref: string) => {
        secretStore.delete(ref)
      },
      resolve: async (ref: string) => {
        const value = secretStore.get(ref)
        return value ? { value } : undefined
      },
    } as never)

    const seenAuthHeaders: string[] = []
    const mockFetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers.Authorization) seenAuthHeaders.push(headers.Authorization)
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number
        method: string
        params?: Record<string, unknown>
      }
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { capabilities: { tools: {}, resources: {} } },
          }),
          { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } },
        )
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'echo_doc',
                  description: '回显文档',
                  inputSchema: {
                    type: 'object',
                    properties: { q: { type: 'string' } },
                    required: ['q'],
                  },
                },
              ],
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.method === 'resources/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { resources: [{ uri: 'doc://1' }] },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.method === 'tools/call') {
        const q = String((body.params?.arguments as { q?: string } | undefined)?.q ?? '')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `HTTP回显:${q}` }] },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
        headers: { 'content-type': 'application/json' },
      })
    }

    const service = new MydshMcpService(ctx, {
      configFilePath: configPath,
      fetchImpl: mockFetch,
    })

    // 1) 保存并连接纯出站 Streamable HTTP 服务：确认凭据隔离、工具挂载与执行。
    const httpView = await service.saveServer({
      name: 'docs-http',
      enabled: true,
      transport: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { 'X-Client': 'mydsh' },
      secretHeaders: { Authorization: 'Bearer ultra-secret-token' },
    })
    expect(httpView.runtime.status).toBe('connected')
    expect(httpView.runtime.tools).toHaveLength(1)
    expect(httpView.runtime.resourceCount).toBe(1)
    expect(httpView.config.secretHeaderKeys).toEqual(['Authorization'])
    expect(seenAuthHeaders[0]).toBe('Bearer ultra-secret-token')

    const rawDiskConfig = await readFile(configPath, 'utf8')
    expect(rawDiskConfig).not.toContain('ultra-secret-token')
    expect(secretStore.size).toBe(1)

    const httpTool = registeredTools.get('mcp__docs_http__echo_doc')
    expect(httpTool).toBeDefined()
    expect(
      await httpTool!.execute({ q: 'hello' }, { signal: new AbortController().signal }),
    ).toEqual({ text: 'HTTP回显:hello' })
    expect(registeredResources.has('docs-http')).toBe(true)

    // 2) 保存并运行真实 Node stdio MCP 子进程，验证握手、调用与停用/销毁清理。
    const stdioScript = join(root, 'fake-stdio-mcp.mjs')
    await writeFile(
      stdioScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: '回声', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'PONG:' + (process.env.TEST_API_KEY || '') }] } }) + '\\n');
  }
});
`,
      'utf8',
    )
    const stdioView = await service.saveServer({
      name: 'local-stdio',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [stdioScript],
      secretEnv: { TEST_API_KEY: 'stdio-secret-42' },
    })
    expect(stdioView.runtime.status).toBe('connected')
    const stdioTool = registeredTools.get('mcp__local_stdio__ping')
    expect(stdioTool).toBeDefined()
    expect(await stdioTool!.execute({}, { signal: new AbortController().signal })).toEqual({
      text: 'PONG:stdio-secret-42',
    })

    // 3) 校验 ACP initialize 能力解析与按引擎能力过滤注入。
    const initNoHttp = parseInitializeResult({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
    })
    expect(initNoHttp.mcpCapabilities).toEqual({ http: false, sse: false })

    const allResolved = await service.resolveAcpServers({ http: true, sse: true })
    expect(allResolved.servers).toHaveLength(2)
    const serializedStdioOnly = serializeMcpServers(allResolved.servers, initNoHttp.mcpCapabilities)
    expect(serializedStdioOnly).toHaveLength(1)
    expect(serializedStdioOnly[0]?.name).toBe('local-stdio')

    const serializedWithHttp = serializeMcpServers(allResolved.servers, { http: true, sse: false })
    expect(serializedWithHttp).toHaveLength(2)

    // 4) 停用并删除服务：工具注销、凭据从 credentials.yaml 清理。
    await service.setServerEnabled(stdioView.config.id, false)
    expect(registeredTools.has('mcp__local_stdio__ping')).toBe(false)
    await service.removeServer(httpView.config.id)
    await service.removeServer(stdioView.config.id)
    expect(registeredTools.size).toBe(0)
    expect(registeredResources.size).toBe(0)
    expect(secretStore.size).toBe(0)

    await ctx.fiber.dispose()
  })
})
