import type { Plugin } from '@deepseek-ai/cordis'
import { sessionUi } from './builtin/session.tsx'
import { acpUi } from './builtin/acp.tsx'
import { sourceControlUi } from './builtin/source-control.tsx'
import { githubUi } from './builtin/github.tsx'
import { filesUi } from './builtin/files.tsx'
import { terminalUi } from './builtin/terminal.tsx'
import { connectionsUi } from './builtin/connections.tsx'
import { browserUi } from './builtin/browser.tsx'
import { settingsUi } from './builtin/settings.tsx'
import { pluginManagerUi } from './builtin/plugin-manager.tsx'

/** 装配顺序只决定安装先后；使用惰性 getter 避免单测从单个内置插件反向导入时触发循环引用 TDZ。 */
export const builtinUiPlugins: readonly { id: string; readonly plugin: Plugin }[] = [
  {
    id: 'mydsh.session-ui',
    get plugin() {
      return sessionUi
    },
  },
  {
    id: 'mydsh.acp-ui',
    get plugin() {
      return acpUi
    },
  },
  {
    id: 'mydsh.source-control-ui',
    get plugin() {
      return sourceControlUi
    },
  },
  {
    id: 'mydsh.github-ui',
    get plugin() {
      return githubUi
    },
  },
  {
    id: 'mydsh.files-ui',
    get plugin() {
      return filesUi
    },
  },
  {
    id: 'mydsh.terminal-ui',
    get plugin() {
      return terminalUi
    },
  },
  {
    id: 'mydsh.connections-ui',
    get plugin() {
      return connectionsUi
    },
  },
  {
    id: 'mydsh.browser-ui',
    get plugin() {
      return browserUi
    },
  },
  {
    id: 'mydsh.settings-ui',
    get plugin() {
      return settingsUi
    },
  },
  {
    id: 'mydsh.plugin-manager-ui',
    get plugin() {
      return pluginManagerUi
    },
  },
]
