/**
 * 桌面命令与 Skill 目录及调用解析单元测试（运行在 Vitest Node 进程）：
 * 校验命令目录裁剪、Skill 列表投影、命令执行结果白名单、UTF-8 字节上限以及斜杠命令解析边界；
 * 纯数据解析测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_COMMAND_DIRECTORY_MAX_ITEMS,
  DESKTOP_COMMAND_LINE_MAX_BYTES,
  parseDesktopCommandExecutionResult,
  parseDesktopCommandList,
  parseDesktopSkillList,
  parseDesktopSlashCommandLine,
  parseDesktopSlashInvocation,
} from '../src/shared/session-capabilities.ts'

describe('桌面命令与 Skill 目录白名单解析', () => {
  it('裁剪命令描述并把未启用的 images: false 规整为省略', () => {
    const parsed = parseDesktopCommandList([
      {
        name: 'compact',
        description: '压缩当前上下文',
        input: { hint: '[focus]', images: false, internal: '不外发' },
        handler: '不外发',
      },
      {
        name: 'image_task',
        description: '处理图片',
        input: { hint: '<说明>', images: true },
      },
    ])

    expect(parsed).toEqual([
      { name: 'compact', description: '压缩当前上下文', input: { hint: '[focus]' } },
      { name: 'image_task', description: '处理图片', input: { hint: '<说明>', images: true } },
    ])
  })

  it('从 skills/list 响应中仅投影界面展示所需字段并剥离本地路径', () => {
    const parsed = parseDesktopSkillList({
      skills: [
        {
          name: 'review-code',
          description: '审查代码',
          whenToUse: '需要结构化检查时',
          modelInvocable: false,
          source: '/Users/luna/不得外发',
          invocation: { userInvocable: true },
        },
      ],
      internal: '不外发',
    })

    expect(parsed).toEqual([
      {
        name: 'review-code',
        description: '审查代码',
        whenToUse: '需要结构化检查时',
        modelInvocable: false,
      },
    ])
  })

  it('拦截大写或非法命令名、重复命令、非法图片标记及超过条目上限的 Skill 列表', () => {
    expect(() => parseDesktopCommandList([{ name: 'Compact', description: '非法大写' }])).toThrow(
      '无效的命令名称',
    )
    expect(() =>
      parseDesktopCommandList([
        { name: 'compact', description: '一' },
        { name: 'compact', description: '二' },
      ]),
    ).toThrow('无效的命令目录')
    expect(() =>
      parseDesktopCommandList([
        { name: 'compact', description: '压缩', input: { hint: '目标', images: '是' } },
      ]),
    ).toThrow('无效的命令图片输入标记')

    const oversizedSkills = Array.from({ length: DESKTOP_COMMAND_DIRECTORY_MAX_ITEMS + 1 }, () => ({
      name: 'same',
      description: '过多',
      modelInvocable: true,
    }))
    expect(() => parseDesktopSkillList({ skills: oversizedSkills })).toThrow('无效的 Skill 目录')
  })
})

describe('桌面命令执行结果与斜杠输入解析', () => {
  it('区分未匹配、成功与失败结果，并丢弃堆栈等内部附加字段', () => {
    expect(parseDesktopCommandExecutionResult(undefined)).toBeUndefined()

    expect(
      parseDesktopCommandExecutionResult({
        commandId: 'command-1',
        result: { kind: 'success', text: '完成', sourceEventSeq: 8, secret: '不外发' },
        attachment: '不外发',
      }),
    ).toEqual({
      commandId: 'command-1',
      result: { kind: 'success', text: '完成', sourceEventSeq: 8 },
    })

    expect(
      parseDesktopCommandExecutionResult({
        commandId: 'command-2',
        result: { kind: 'error', text: '参数无效', stack: '不外发' },
      }),
    ).toEqual({
      commandId: 'command-2',
      result: { kind: 'error', text: '参数无效' },
    })
  })

  it('拒绝缺少错误文案、负源事件序号以及未知 kind 的执行结果', () => {
    expect(() =>
      parseDesktopCommandExecutionResult({ commandId: 'command-1', result: { kind: 'error' } }),
    ).toThrow('无效的命令错误文本')
    expect(() =>
      parseDesktopCommandExecutionResult({
        commandId: 'command-1',
        result: { kind: 'success', sourceEventSeq: -1 },
      }),
    ).toThrow('无效的命令源事件序号')
    expect(() =>
      parseDesktopCommandExecutionResult({ commandId: 'command-1', result: { kind: 'future' } }),
    ).toThrow('无效的命令执行结果')
  })

  it('按 UTF-8 字节上限与命令名格式校验完整斜杠命令行', () => {
    expect(parseDesktopSlashCommandLine('/compact  保留原始空白')).toBe('/compact  保留原始空白')
    expect(parseDesktopSlashCommandLine('/compact\n下一行')).toBe('/compact\n下一行')
    expect(parseDesktopSlashCommandLine('compact')).toBeNull()
    expect(parseDesktopSlashCommandLine('/Compact')).toBeNull()
    expect(parseDesktopSlashCommandLine(`/${'a'.repeat(161)}`)).toBeNull()
    expect(
      parseDesktopSlashCommandLine(`/x ${'😀'.repeat(DESKTOP_COMMAND_LINE_MAX_BYTES / 4)}`),
    ).toBeNull()
  })

  it('提取规范的斜杠调用名并保留参数原样空白，拒绝前导空格或非法名称', () => {
    expect(parseDesktopSlashInvocation('/compact  保留原始空白')).toEqual({
      name: 'compact',
      line: '/compact  保留原始空白',
    })
    expect(parseDesktopSlashInvocation('/1-review\n下一行')).toEqual({
      name: '1-review',
      line: '/1-review\n下一行',
    })
    expect(parseDesktopSlashInvocation(' /compact')).toBeNull()
    expect(parseDesktopSlashInvocation('/')).toBeNull()
    expect(parseDesktopSlashInvocation('/Compact')).toBeNull()
  })
})
