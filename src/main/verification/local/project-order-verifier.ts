/**
 * 项目选择器排序规则设置与手动调序真实 Electron 验收器。
 * 验证默认「最近操作优先」、显式操作即时置顶、设置页切换规则、选择器直达设置入口、
 * 键盘与拖拽手动调序、手动顺序跨 IPC 持久化，以及明暗主题与 1280×800 / 1440×900 视口无溢出。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DesktopManagedProject } from '../../../shared/projects.ts'
import { captureVerifiedPage, clickTrustedElement } from '../desktop-verifier.ts'
import { waitForColorScheme, waitForWindowSize } from '../host-verify-context.ts'
import { waitForSettingsDialogClosed } from './settings-pages-verifier.ts'
import type { LocalVerifyState } from './state.ts'

interface TemporaryProjectFixture {
  id: string | null
  readonly name: string
  readonly dir: string
}

async function waitForSelectorMenuState(
  state: LocalVerifyState,
  predicateSource: string,
  errorMessage: string,
): Promise<void> {
  const ready = (await state.bridge.win.webContents.executeJavaScript(`(async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (${predicateSource}) return true
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return false
  })()`)) as boolean
  if (!ready) throw new Error(errorMessage)
}

async function openProjectSelectorMenu(state: LocalVerifyState): Promise<void> {
  const alreadyOpen = (await state.bridge.win.webContents.executeJavaScript(
    `document.querySelector('.project-focus-menu[role="menu"]') !== null`,
  )) as boolean
  if (!alreadyOpen) {
    await clickTrustedElement(state.bridge.win, '.project-selector')
  }
  await waitForSelectorMenuState(
    state,
    `document.querySelector('.project-focus-menu[role="menu"][data-menu-motion="open"]') !== null`,
    '项目选择器菜单未顺利展开',
  )
}

async function closeProjectSelectorMenu(state: LocalVerifyState): Promise<void> {
  const open = (await state.bridge.win.webContents.executeJavaScript(
    `document.querySelector('.project-focus-menu') !== null`,
  )) as boolean
  if (!open) return
  state.bridge.win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  state.bridge.win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await waitForSelectorMenuState(
    state,
    `document.querySelector('.project-focus-menu') === null`,
    '项目选择器菜单未能通过 Escape 关闭',
  )
}

async function selectProjectInSelector(
  state: LocalVerifyState,
  projectName: string,
): Promise<void> {
  await openProjectSelectorMenu(state)
  await state.bridge.win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')]
      .find(node => node.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(projectName)})
    if (!(row instanceof HTMLButtonElement)) throw new Error('项目选择器中缺少目标项目：' + ${JSON.stringify(projectName)})
    row.click()
  })()`)
  await waitForSelectorMenuState(
    state,
    `document.querySelector('.project-selector__title')?.textContent?.trim() === ${JSON.stringify(projectName)} && document.querySelector('.project-focus-menu') === null`,
    `未能通过项目选择器切换到 ${projectName}`,
  )
}

async function createTempManagedProjects(
  state: LocalVerifyState,
  created: TemporaryProjectFixture[],
): Promise<TemporaryProjectFixture[]> {
  /* oxlint-disable no-await-in-loop -- 按固定顺序创建两个隔离目录与受管项目以便校验排序变化。 */
  for (const name of ['order-zeta', 'order-alpha']) {
    const dir = join(state.bridge.verifyHome, `verify-${name}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // 先登记目录再调 Host，确保半途失败时 finally 也能回收已建目录与首个受管项目。
    const fixture: TemporaryProjectFixture = { id: null, name, dir }
    created.push(fixture)
    const project = (await state.bridge.win.webContents.executeJavaScript(
      `window.dshDesktop.host.call('createManagedProject', { name: ${JSON.stringify(name)}, paths: [${JSON.stringify(dir)}] })`,
    )) as DesktopManagedProject
    fixture.id = project.id
  }
  /* oxlint-enable no-await-in-loop */
  return created
}

async function cleanupTempManagedProjects(
  state: LocalVerifyState,
  fixtures: readonly TemporaryProjectFixture[],
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 清理阶段顺序删除临时项目并容忍单个条目已不存在。 */
  for (const fixture of fixtures) {
    if (fixture.id !== null) {
      try {
        await state.bridge.win.webContents.executeJavaScript(
          `window.dshDesktop.host.call('deleteManagedProject', { projectId: ${JSON.stringify(fixture.id)}, sessionAction: 'delete-sessions' })`,
        )
      } catch {
        /* 临时项目不存在时继续回收其余夹具。 */
      }
    }
    rmSync(fixture.dir, { recursive: true, force: true })
  }
  /* oxlint-enable no-await-in-loop */
}

async function verifyDefaultRecentSelectorAndCaptures(
  state: LocalVerifyState,
  fixtures: readonly TemporaryProjectFixture[],
  initialProjectName: string,
): Promise<void> {
  await openProjectSelectorMenu(state)
  await waitForSelectorMenuState(
    state,
    `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')].length >= 3`,
    '项目选择器未同步展示新增的两个临时项目',
  )
  await closeProjectSelectorMenu(state)
  // 依次操作 order-zeta 与主项目，验证「最近操作优先」把最近操作项置顶、未操作项排在后面。
  await selectProjectInSelector(state, fixtures[0]!.name)
  await new Promise(resolve => {
    setTimeout(resolve, 25)
  })
  await selectProjectInSelector(state, initialProjectName)
  await openProjectSelectorMenu(state)

  const audit = (await state.bridge.win.webContents.executeJavaScript(`(() => {
    const menu = document.querySelector('.project-focus-menu[role="menu"]')
    const sortButton = menu?.querySelector('.project-preview-sort-button')
    const workRow = menu?.querySelector('[role="menuitem"][data-project-id="project:work"]')
    const rows = [...(menu?.querySelectorAll('[role="menuitemradio"]') ?? [])]
    const names = rows.map(row => row.querySelector('strong')?.textContent?.trim() ?? '')
    const allReorderable = rows.every(
      row => row instanceof HTMLButtonElement && row.dataset.reorderable === 'true' && row.draggable === true,
    )
    const noOverflow = menu instanceof HTMLElement && menu.scrollWidth <= menu.clientWidth + 1
    return {
      sortLabel: sortButton?.textContent?.trim() ?? '',
      workPinnedAndFixed: workRow instanceof HTMLButtonElement && workRow.dataset.reorderable === undefined,
      allReorderable,
      noOverflow,
      names,
    }
  })()`)) as {
    sortLabel: string
    workPinnedAndFixed: boolean
    allReorderable: boolean
    noOverflow: boolean
    names: string[]
  }
  const mainIndex = audit.names.indexOf(initialProjectName)
  const zetaIndex = audit.names.indexOf(fixtures[0]!.name)
  const alphaIndex = audit.names.indexOf(fixtures[1]!.name)
  if (
    audit.sortLabel !== '最近操作' ||
    !audit.workPinnedAndFixed ||
    !audit.allReorderable ||
    !audit.noOverflow ||
    mainIndex !== 0 ||
    zetaIndex !== 1 ||
    alphaIndex <= zetaIndex
  ) {
    throw new Error(`项目选择器默认最近操作排序或布局验收失败：${JSON.stringify(audit)}`)
  }

  state.bridge.settingsController.publish(
    state.bridge.settingsStore.update({ colorScheme: 'light' }),
  )
  await waitForColorScheme(state.bridge.win, 'light')
  writeFileSync(
    state.bridge.artifactPath('verify-project-order-selector-light.png'),
    (await captureVerifiedPage(state.bridge.win)).toPNG(),
  )
  state.bridge.settingsController.publish(
    state.bridge.settingsStore.update({ colorScheme: 'dark' }),
  )
  await waitForColorScheme(state.bridge.win, 'dark')
  writeFileSync(
    state.bridge.artifactPath('verify-project-order-selector-dark.png'),
    (await captureVerifiedPage(state.bridge.win)).toPNG(),
  )
}

async function verifySortSettingsShortcutAndRuleSwitch(state: LocalVerifyState): Promise<void> {
  await clickTrustedElement(state.bridge.win, '.project-preview-sort-button')
  await waitForSelectorMenuState(
    state,
    `document.querySelector('.settings-dialog[role="dialog"]') !== null && document.querySelector('[role="combobox"][aria-label="项目排序规则"]') !== null`,
    '点击项目选择器排序按钮未直达项目管理设置页',
  )
  writeFileSync(
    state.bridge.artifactPath('verify-project-order-settings-dark.png'),
    (await captureVerifiedPage(state.bridge.win)).toPNG(),
  )
  state.bridge.settingsController.publish(
    state.bridge.settingsStore.update({ colorScheme: 'light' }),
  )
  await waitForColorScheme(state.bridge.win, 'light')
  writeFileSync(
    state.bridge.artifactPath('verify-project-order-settings-light.png'),
    (await captureVerifiedPage(state.bridge.win)).toPNG(),
  )
  state.bridge.win.setSize(1_440, 900)
  await waitForWindowSize(state.bridge.win, 1_440, 900)
  const settingsOverflow = (await state.bridge.win.webContents.executeJavaScript(`(() => {
    const content = document.querySelector('.settings-dialog .settings-content')
    return !(content instanceof HTMLElement) || content.scrollWidth > content.clientWidth + 1
  })()`)) as boolean
  if (settingsOverflow) throw new Error('放大窗口下项目管理排序设置页出现水平溢出')
  state.bridge.win.setSize(1_280, 800)
  await waitForWindowSize(state.bridge.win, 1_280, 800)

  await clickTrustedElement(state.bridge.win, '[role="combobox"][aria-label="项目排序规则"]')
  await waitForSelectorMenuState(
    state,
    `[...document.querySelectorAll('[role="option"]')].some(option => option.textContent?.trim() === '按名称排序（A–Z）')`,
    '项目排序规则下拉列表未展开',
  )
  await state.bridge.win.webContents.executeJavaScript(`(() => {
    const target = [...document.querySelectorAll('[role="option"]')]
      .find(option => option.textContent?.trim() === '按名称排序（A–Z）')
    if (target instanceof HTMLElement) target.click()
  })()`)
  await waitForSelectorMenuState(
    state,
    `(() => {
      const names = [...document.querySelectorAll('.settings-projects-list .settings-project-row strong')]
        .map(node => node.textContent?.trim() ?? '')
      const alpha = names.indexOf('order-alpha')
      const zeta = names.indexOf('order-zeta')
      return alpha >= 0 && zeta > alpha
    })()`,
    '切换按名称排序后项目列表未按名称重排',
  )
  if (state.bridge.settingsStore.read().projectSortMode !== 'name') {
    throw new Error('切换项目排序规则后主进程设置未持久化为 name')
  }
  await clickTrustedElement(state.bridge.win, '.settings-dialog button[aria-label="关闭设置"]')
  await waitForSettingsDialogClosed(state)
}

async function verifyDragLastProjectToTop(state: LocalVerifyState): Promise<string> {
  const draggedId = (await state.bridge.win.webContents.executeJavaScript(`(async () => {
    const rows = [...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')]
    const first = rows[0]
    const last = rows.at(-1)
    if (!(first instanceof HTMLButtonElement) || !(last instanceof HTMLButtonElement)) return ''
    const draggedName = last.querySelector('strong')?.textContent?.trim() ?? ''
    const targetId = last.getAttribute('data-project-id') ?? ''
    const dataTransfer = new DataTransfer()
    last.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }))
    const firstRect = first.getBoundingClientRect()
    first.dispatchEvent(new DragEvent('dragover', {
      bubbles: true,
      cancelable: true,
      clientY: firstRect.top + 2,
      dataTransfer,
    }))
    first.dispatchEvent(new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      clientY: firstRect.top + 2,
      dataTransfer,
    }))
    last.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer }))
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const names = [...document.querySelectorAll('.project-focus-menu [role="menuitemradio"] strong')]
        .map(node => node.textContent?.trim() ?? '')
      if (names[0] === draggedName) return targetId
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return ''
  })()`)) as string
  if (draggedId === '') throw new Error('项目选择器拖拽调序未将末尾项目移至首位')
  return draggedId
}

async function verifyManualReorderAndPersistence(state: LocalVerifyState): Promise<void> {
  await openProjectSelectorMenu(state)
  const beforeNames = (await state.bridge.win.webContents.executeJavaScript(
    `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"] strong')].map(node => node.textContent?.trim() ?? '')`,
  )) as string[]
  const sortLabelBefore = (await state.bridge.win.webContents.executeJavaScript(
    `document.querySelector('.project-preview-sort-button')?.textContent?.trim() ?? ''`,
  )) as string
  if (sortLabelBefore !== '按名称') {
    throw new Error(`项目选择器未同步设置中的按名称排序标签：${sortLabelBefore}`)
  }
  const targetName = beforeNames.at(-1)!
  const previousIndex = beforeNames.length - 1
  await state.bridge.win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')]
    const row = rows.find(node => node.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(targetName)})
    if (!(row instanceof HTMLButtonElement)) throw new Error('未找到待键盘调序的项目行')
    row.focus()
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))
  })()`)
  await waitForSelectorMenuState(
    state,
    `(() => {
      const menu = document.querySelector('.project-focus-menu[role="menu"]')
      if (!(menu instanceof HTMLElement)) return false
      const names = [...menu.querySelectorAll('[role="menuitemradio"] strong')].map(node => node.textContent?.trim() ?? '')
      const label = menu.querySelector('.project-preview-sort-button')?.textContent?.trim() ?? ''
      return names.indexOf(${JSON.stringify(targetName)}) === ${String(previousIndex - 1)} && label === '手动排序'
    })()`,
    '项目选择器 Alt+方向键手动调序后未原地更新顺序或未切至手动排序',
  )
  const draggedId = await verifyDragLastProjectToTop(state)

  if (state.bridge.settingsStore.read().projectSortMode !== 'manual') {
    throw new Error('手动调序后主进程设置未自动切换为 manual')
  }
  const persistence = (await state.bridge.win.webContents.executeJavaScript(`(async () => {
    let lastVisible = []
    let lastPersisted = []
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const visibleIds = [...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')]
        .map(node => node.getAttribute('data-project-id') ?? '')
      const managed = await window.dshDesktop.host.call('listManagedProjects', {})
      const persistedIds = managed.map(item => item.id)
      lastVisible = visibleIds
      lastPersisted = persistedIds
      if (
        visibleIds[0] === ${JSON.stringify(draggedId)} &&
        visibleIds.length === persistedIds.length &&
        visibleIds.every((id, index) => id === persistedIds[index])
      ) {
        return { ok: true, visibleIds, persistedIds }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return { ok: false, visibleIds: lastVisible, persistedIds: lastPersisted }
  })()`)) as { ok: boolean; visibleIds: string[]; persistedIds: string[] }
  if (!persistence.ok) {
    throw new Error(
      `手动调序后的项目顺序未通过 setManagedProjectOrder 持久化到项目注册表：${JSON.stringify({
        draggedId,
        visibleIds: persistence.visibleIds,
        persistedIds: persistence.persistedIds,
      })}`,
    )
  }
  await closeProjectSelectorMenu(state)
}

/** 验证项目选择器默认最近操作排序、设置页排序规则切换以及选择器内手动调序与持久化。 */
export async function verifyProjectOrderSettingsAndReorder(state: LocalVerifyState): Promise<void> {
  const originalScheme = state.bridge.settingsStore.read().colorScheme
  const originalSortMode = state.bridge.settingsStore.read().projectSortMode
  const originalSize = state.bridge.win.getSize()
  const initialProjectName = (await state.bridge.win.webContents.executeJavaScript(
    `document.querySelector('.project-selector__title')?.textContent?.trim() ?? ''`,
  )) as string
  const fixtures: TemporaryProjectFixture[] = []
  try {
    await createTempManagedProjects(state, fixtures)
    await verifyDefaultRecentSelectorAndCaptures(state, fixtures, initialProjectName)
    await verifySortSettingsShortcutAndRuleSwitch(state)
    await verifyManualReorderAndPersistence(state)
    state.projectOrderReady = true
    console.log('desktop-shell-verify-local: project-order', { projectOrderReady: true })
  } finally {
    await closeProjectSelectorMenu(state).catch(() => undefined)
    const dialogOpen = (await state.bridge.win.webContents
      .executeJavaScript(`document.querySelector('.settings-dialog[role="dialog"]') !== null`)
      .catch(() => false)) as boolean
    if (dialogOpen) {
      await clickTrustedElement(
        state.bridge.win,
        '.settings-dialog button[aria-label="关闭设置"]',
      ).catch(() => undefined)
      await waitForSettingsDialogClosed(state).catch(() => undefined)
    }
    await cleanupTempManagedProjects(state, fixtures)
    state.bridge.settingsController.publish(
      state.bridge.settingsStore.update({
        colorScheme: originalScheme,
        projectSortMode: originalSortMode,
      }),
    )
    await waitForColorScheme(state.bridge.win, originalScheme).catch(() => undefined)
    state.bridge.win.setSize(originalSize[0] ?? 1_280, originalSize[1] ?? 800)
    await waitForWindowSize(
      state.bridge.win,
      originalSize[0] ?? 1_280,
      originalSize[1] ?? 800,
    ).catch(() => undefined)
  }
}
