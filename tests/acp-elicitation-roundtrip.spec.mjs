/** 验证编译后的 `@mydsh/acp` 通过常驻连接池与会话状态机完成 `elicitation/create` 双向问答闭环。 */
import { describe, expect, it } from 'vitest'
import { LiveAcpSessionClient } from '../packages/acp/client/lib/client.js'
import { AcpEnginePool } from '../packages/acp/client/lib/engine-pool.js'

const INLINE_MOCK_SERVER = `
let buf = '';
let hasElicit = false;
let promptId = null;
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      hasElicit = Boolean(m.params?.clientCapabilities?.elicitation?.form);
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Mock', version: '1' }, agentCapabilities: {} } });
    } else if (m.method === 'session/new') {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'remote-e1' } });
    } else if (m.method === 'session/prompt') {
      promptId = m.id;
      if (!hasElicit) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'remote-e1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'no-cap' } } } });
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      } else {
        send({
          jsonrpc: '2.0', id: 'srv-1', method: 'elicitation/create',
          params: {
            sessionId: 'remote-e1', mode: 'form', message: 'The agent has 2 questions.',
            requestedSchema: {
              type: 'object',
              properties: {
                q1: { type: 'string', title: '风格？', oneOf: [{ const: '1', title: '(Recommended) A' }, { const: '2', title: 'B' }] },
                q1_other: { type: 'string', title: 'Other' },
                q2: { type: 'array', title: '清理项？', items: { anyOf: [{ const: '1', title: 'crates' }, { const: '2', title: 'target' }] } },
                q2_other: { type: 'string', title: 'Other' },
              },
            },
          },
        });
      }
    } else if (m.id === 'srv-1') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'remote-e1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(m.result) } } } });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    }
  }
});
`

describe('@mydsh/acp 编译产物 elicitation/create 端到端闭环', () => {
  it('常驻连接池声明 elicitation.form 后收到 elicitation/create 并准确回传多题答案', async () => {
    const profile = {
      id: 'mock-elicit',
      revision: 1,
      name: 'Mock Elicit',
      builtin: null,
      command: process.execPath,
      args: ['-e', INLINE_MOCK_SERVER],
      sandbox: false,
      defaultDomains: [],
      disabled: false,
    }
    const pool = new AcpEnginePool(0)
    const conn = await pool.acquire(profile, process.cwd())
    const client = new LiveAcpSessionClient({
      id: '11111111-1111-4111-8111-111111111111',
      profile,
      projectId: 'project:test',
      workspaceId: null,
      cwd: process.cwd(),
      enabledDomains: [],
      connection: conn,
    })
    try {
      await client.start()
      await client.setTurbo(true)
      const seenEvents = []
      const unsubscribe = client.subscribe(event => {
        seenEvents.push(event)
        if (event.type === 'interaction-added') {
          expect(event.interaction.source).toBe('acp-elicitation')
          expect(event.interaction.questions).toHaveLength(2)
          expect(
            client.respondInteraction(event.interaction.interactionId, false, [
              { id: 'q1', selected: ['1'], customText: null },
              { id: 'q2', selected: ['1', '2'], customText: '保留备份' },
            ]),
          ).toBe(true)
        }
      })
      try {
        await client.prompt('ask me')
      } finally {
        unsubscribe()
      }
      const assistant = client.getSnapshot().timeline.find(item => item.kind === 'assistant')
      expect(assistant?.kind === 'assistant' ? JSON.parse(assistant.text) : null).toEqual({
        action: 'accept',
        content: { q1: '1', q2: ['1', '2'], q2_other: '保留备份' },
      })
      expect(seenEvents.some(event => event.type === 'interaction-resolved')).toBe(true)
    } finally {
      await client.close()
      await pool.disposeAll()
    }
  })
})
