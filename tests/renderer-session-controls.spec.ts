/**
 * Renderer 会话控制边界单元测试（运行在 Vitest Node 环境）：
 * 校验模型目录解析、会话模型投影合成、权限目录与当前值合并以及权限切换命令结果归类。
 * 纯函数边界验证，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import {
  parseModelSelectionProjection,
  parsePermissionCatalog,
  parsePermissionCurrent,
  parseSelectedModelResponse,
  parseSessionModels,
  permissionCommandError,
  permissionPresetDescription,
  permissionPresetLabel,
  permissionSelectionFrom,
} from '../src/renderer/src/domain/session-controls.ts'

function createSampleModelCatalog() {
  return {
    default: { provider: '官方', model: '默认模型' },
    routableProviders: ['官方', '旧路由'],
    groups: [
      {
        id: '提供方-1',
        name: '提供方一',
        models: [
          {
            id: '模型-1',
            name: '模型一',
            description: '测试模型',
            reasoning: {
              efforts: [
                { id: 'low', name: '低' },
                { id: 'max', name: '最大' },
              ],
              defaultEffort: 'low',
            },
          },
        ],
      },
    ],
    failures: [{ id: '故障提供方', name: '故障提供方', message: '目录暂不可用' }],
  }
}

function createSamplePermissionCatalog() {
  return {
    options: [
      { value: 'workspace-write', name: 'Workspace Write' },
      { value: 'danger-full-access', name: 'Full access', description: '不限制文件访问。' },
    ],
  }
}

describe('renderer 会话模型目录边界', () => {
  it('合并 Host 目录与 Session 模型投影，允许 current 指向目录外的已路由模型', () => {
    const projection = parseModelSelectionProjection({
      asOfSeq: 7,
      values: {
        modelSelection: {
          lastUsed: { provider: '官方', model: '默认模型' },
          next: { provider: '旧路由', model: '仍可使用的模型' },
        },
      },
    })
    const parsed = parseSessionModels(createSampleModelCatalog(), projection?.next)

    expect(parsed).toMatchObject({
      default: { provider: '官方', model: '默认模型' },
      current: { provider: '旧路由', model: '仍可使用的模型' },
      routable: true,
    })
    expect(parsed?.groups[0]?.models[0]?.reasoning?.efforts.map(item => item.id)).toEqual([
      'low',
      'max',
    ])
    expect(parsed?.failures).toHaveLength(1)
  })

  it('拒绝非法模型目录结构，无选中投影时回退至 Host 默认模型并保留推理强度解析', () => {
    expect(
      parseSessionModels({ default: {}, routableProviders: [], groups: [], failures: [] }),
    ).toBeNull()

    expect(
      parseSessionModels({
        default: { provider: 'p', model: 'm' },
        routableProviders: ['p', ''],
        groups: [{ id: 'p', name: 'P', models: [{ id: 'm' }] }],
        failures: [],
      }),
    ).toBeNull()

    expect(
      parseSessionModels({
        default: { provider: 'p', model: 'm' },
        routableProviders: [],
        groups: [],
        failures: [],
      }),
    ).toMatchObject({
      current: { provider: 'p', model: 'm' },
      routable: false,
    })

    expect(
      parseSelectedModelResponse({
        selected: { provider: 'p', model: 'm', reasoningEffort: 'max' },
      }),
    ).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  })
})

describe('renderer 权限投影边界', () => {
  it('分别从会话投影提取当前权限值，从进程目录解析合法预设列表', () => {
    expect(
      parsePermissionCurrent({ values: { permissions: { currentValue: 'workspace-write' } } }),
    ).toBe('workspace-write')
    expect(
      parsePermissionCurrent({
        projections: { values: { permissions: { currentValue: 'custom' } } },
      }),
    ).toBe('custom')
    // 投影帧缺失 currentValue 时按未知处理，避免渲染伪造的默认权限状态。
    expect(parsePermissionCurrent({ values: { permissions: {} } })).toBeNull()
    expect(parsePermissionCurrent(undefined)).toBeNull()

    const parsedCatalog = parsePermissionCatalog(createSamplePermissionCatalog())
    expect(parsedCatalog).toEqual([
      { value: 'workspace-write', name: 'Workspace Write', selectable: true },
      {
        value: 'danger-full-access',
        name: 'Full access',
        description: '不限制文件访问。',
        selectable: true,
      },
    ])

    expect(parsePermissionCatalog({ options: [] })).toBeNull()
    expect(parsePermissionCatalog({ options: [{ value: 'a' }] })).toBeNull()
    expect(parsePermissionCatalog(null)).toBeNull()
  })

  it('仅暴露目录声明的可切换项，保留目录外的当前值且缺任一来源时不合成控件状态', () => {
    const options = parsePermissionCatalog(createSamplePermissionCatalog())
    const customSelection = permissionSelectionFrom('custom', options)
    expect(customSelection?.currentValue).toBe('custom')
    expect(customSelection?.options).toEqual(options)

    const legacySelection = permissionSelectionFrom('legacy-preset', options)
    expect(legacySelection?.options).toEqual(options)

    expect(permissionSelectionFrom(null, options)).toBeNull()
    expect(permissionSelectionFrom('workspace-write', null)).toBeNull()
  })

  it('为内置权限提供中文文案，保留运行核心显式名称并将未知标识转为标题格式', () => {
    expect(permissionPresetLabel('read-only', 'read-only')).toBe('仅可查看')
    expect(permissionPresetLabel('workspace-write', 'workspace-write')).toBe('工作区内修改')
    expect(permissionPresetLabel('danger-full-access', 'danger-full-access')).toBe('完全权限')
    expect(permissionPresetLabel('workspace-write', 'Workspace Write')).toBe('Workspace Write')
    expect(permissionPresetLabel('team-readonly', 'team-readonly')).toBe('Team Readonly')
    expect(permissionPresetLabel('自定义', '自定义')).toBe('自定义')

    expect(
      permissionPresetDescription({ value: 'read-only', name: 'read-only', selectable: true }),
    ).toContain('只能查看')
  })

  it('标记目录中可选目标并准确区分权限切换命令成功、业务报错与响应缺失', () => {
    const selection = permissionSelectionFrom(
      'workspace-write',
      parsePermissionCatalog(createSamplePermissionCatalog()),
    )
    expect(
      selection?.options.some(option => option.value === 'danger-full-access' && option.selectable),
    ).toBe(true)

    expect(permissionCommandError({ commandId: 'c', result: { kind: 'success' } })).toBeNull()
    expect(
      permissionCommandError({ commandId: 'c', result: { kind: 'error', text: '拒绝切换' } }),
    ).toBe('拒绝切换')
    expect(permissionCommandError(undefined)).toBe('权限切换暂不可用')
  })
})
