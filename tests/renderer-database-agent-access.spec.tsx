/**
 * 数据库 Agent 权限配置页单元测试（运行在 Vitest jsdom 环境）：
 * 校验连接开关默认关闭、开启后按只读起步再切换权限档位、表规则细化及 SQLite 系统保留表前置拦截。
 */
// @vitest-environment jsdom

import { ConfigProvider } from 'antd'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createDefaultAgentAccess,
  DatabaseAgentAccessTab,
  validateAgentAccessDraft,
} from '../src/renderer/src/features/connections/DatabaseAgentAccessTab.tsx'

afterEach(cleanup)

function ControlledAgentAccessTab() {
  const [draft, setDraft] = useState(createDefaultAgentAccess)
  return (
    <ConfigProvider>
      <DatabaseAgentAccessTab value={draft} onChange={setDraft} />
    </ConfigProvider>
  )
}

describe('DatabaseAgentAccessTab 权限档位与草稿校验', () => {
  it('默认关闭连接开放开关，开启后落到只读档位并支持切换档位与新增表级规则', () => {
    render(<ControlledAgentAccessTab />)

    const toggle = screen.getByRole('switch', { name: '向模型开放此连接' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: /只读/u })).toBeNull()

    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: /只读/u }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: /数据读写/u }))
    expect(screen.getByRole('button', { name: /数据读写/u }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(screen.getByRole('button', { name: /完整访问/u }).getAttribute('aria-pressed')).toBe(
      'false',
    )

    fireEvent.click(screen.getByRole('button', { name: '添加表规则' }))
    const insertCheckbox = screen.getByRole<HTMLInputElement>('checkbox', { name: '新增' })
    const ddlCheckbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'DDL' })
    expect(insertCheckbox.checked).toBe(true)
    expect(ddlCheckbox.disabled).toBe(true)
  })

  it('对 SQLite 引擎在草稿校验阶段拦截 sqlite_* 系统保留表', () => {
    const validationError = validateAgentAccessDraft(
      {
        enabled: true,
        mode: 'readonly',
        tableRules: [
          {
            schema: 'main',
            table: 'sqlite_master',
            select: true,
            insert: false,
            update: false,
            delete: false,
            ddl: false,
          },
        ],
      },
      'sqlite',
    )

    expect(validationError).toContain('系统保留表 sqlite_master')
  })
})
