/**
 * CDP 页面快照采集脚本与敏感场景检测模块：生成视口优先的 `@eN` 交互元素树，
 * 识别验证码、支付页与密码输入等必须交由用户人工接管的页面状态。
 * 纯函数与浏览器侧只读脚本模板模块，不持有运行期资源。
 */
import type { CdpHandoffInfo, CdpSnapshotElement, CdpViewportSize } from './cdp-transport.ts'

/** 注入目标页面执行的只读 DOM 采集脚本，提取可见交互控件与安全信号而不修改页面状态。 */
export const COLLECT_DOM_SNAPSHOT_SCRIPT = `(() => {
  const MAX_ITEMS = 220;
  const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
  const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
  const interactiveSelector = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="combobox"]',
    '[contenteditable="true"]'
  ].join(',');
  const captchaMarkers = ['recaptcha', 'hcaptcha', 'challenges.cloudflare.com', 'turnstile', 'arkoselabs', 'geetest'];
  let hasCaptcha = Boolean(document.querySelector('.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]'));
  if (!hasCaptcha) {
    for (const frame of document.querySelectorAll('iframe')) {
      const src = (frame.getAttribute('src') || '').toLowerCase();
      const title = (frame.getAttribute('title') || '').toLowerCase();
      if (captchaMarkers.some(m => src.includes(m)) || /captcha|recaptcha|hcaptcha/i.test(title)) {
        hasCaptcha = true;
        break;
      }
    }
  }
  const compact = text => String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const isRendered = node => {
    const style = window.getComputedStyle(node);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const box = node.getBoundingClientRect();
    return box.width >= 2 && box.height >= 2;
  };
  const inferRole = (node, tag, inputType) => {
    const explicit = compact(node.getAttribute('role'));
    if (explicit) return explicit;
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    return inputType || tag;
  };
  const elements = [];
  let hasPasswordInput = false;
  for (const node of document.querySelectorAll(interactiveSelector)) {
    if (elements.length >= MAX_ITEMS) break;
    if (!isRendered(node)) continue;
    const tag = node.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(node.type || node.getAttribute('type') || 'text').trim().toLowerCase() : undefined;
    if (inputType === 'password') hasPasswordInput = true;
    const box = node.getBoundingClientRect();
    const inViewport = box.bottom >= 0 && box.right >= 0 && box.top <= vh && box.left <= vw;
    const ariaLabel = compact(node.getAttribute('aria-label'));
    const associatedLabel = node.id ? compact(document.querySelector('label[for="' + CSS.escape(node.id) + '"]')?.textContent) : '';
    const innerLabel = compact(node.innerText || node.textContent || node.getAttribute('title') || node.getAttribute('alt'));
    const placeholder = compact(node.getAttribute('placeholder'));
    const name = ariaLabel || associatedLabel || innerLabel || placeholder || tag;
    let value;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      value = inputType === 'password' ? (node.value ? '••••••' : '') : compact(node.value);
    }
    elements.push({
      tag,
      role: inferRole(node, tag, inputType),
      name,
      value,
      placeholder: placeholder || undefined,
      href: tag === 'a' ? compact(node.getAttribute('href')) : undefined,
      inputType,
      disabled: Boolean(node.disabled || node.getAttribute('aria-disabled') === 'true'),
      checked: typeof node.checked === 'boolean' && (inputType === 'checkbox' || inputType === 'radio') ? node.checked : undefined,
      inViewport,
      rect: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
      center: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) },
      selectorHint: node.id ? '#' + CSS.escape(node.id) : undefined
    });
  }
  const headings = Array.from(document.querySelectorAll('h1,h2,h3')).slice(0, 8).map(h => compact(h.textContent)).filter(Boolean);
  const bodySnippet = compact((document.body && document.body.innerText) || '').slice(0, 1200);
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
    headings,
    bodySnippet,
    elements,
    signals: { hasCaptcha, hasPasswordInput }
  };
})()`

/** 浏览器侧 DOM 快照原始采集数据结构。 */
export interface RawDomSnapshot {
  url: string
  title: string
  viewport: CdpViewportSize
  scroll?: { x: number; y: number }
  headings: string[]
  bodySnippet: string
  elements: Omit<CdpSnapshotElement, 'ref'>[]
  signals: { hasCaptcha: boolean; hasPasswordInput: boolean }
}

const PAYMENT_PAGE_PATTERN =
  /(?:checkout|payment|pay\.|billing|stripe\.com|paypal\.com|alipay\.com|wx\.tenpay\.com)/iu
const CAPTCHA_COPY_PATTERN =
  /(?:verify you are human|i am not a robot|cloudflare turnstile|人机验证|请完成安全验证|滑动拼图)/iu
const PAYMENT_BUTTON_PATTERN =
  /(?:pay now|complete purchase|place order|confirm payment|立即支付|确认付款|提交订单|确认支付|转账|结算)/iu

const LANDMARK_ROLES = new Set([
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'form',
  'dialog',
  'alert',
  'heading',
  'status',
])

const MAX_AX_LANDMARKS = 24
const DEFAULT_SNAPSHOT_BUDGET = 32 * 1024
const ELEMENT_BUDGET_RESERVE = 512
const LANDMARK_BUDGET_RESERVE = 256

/** 判断当前页面是否命中验证码、支付结算或密码登录等受保护场景；命中时返回人工接管提示。 */
export function detectSensitiveHandoff(input: {
  url: string
  title: string
  bodySnippet?: string
  hasCaptcha?: boolean
  hasPasswordInput?: boolean
}): CdpHandoffInfo | undefined {
  const combinedText = `${input.title} ${input.bodySnippet ?? ''}`
  if (input.hasCaptcha || CAPTCHA_COPY_PATTERN.test(combinedText)) {
    return {
      required: true,
      category: 'captcha',
      reason: '页面包含人机验证或验证码挑战，请由用户手动完成验证后再继续。',
      url: input.url,
    }
  }
  if (PAYMENT_PAGE_PATTERN.test(input.url)) {
    return {
      required: true,
      category: 'payment',
      reason: '当前位于支付或结算页面，涉及资金操作必须由用户亲自确认与完成。',
      url: input.url,
    }
  }
  if (input.hasPasswordInput) {
    return {
      required: true,
      category: 'auth',
      reason: '当前页面包含密码输入框，建议由用户手动完成登录凭据输入后再继续自动化。',
      url: input.url,
    }
  }
  return undefined
}

/** 判断即将触发点击的页面控件是否属于密码输入框或支付确认类敏感按钮。 */
export function isSensitiveSubmitElement(
  element: Pick<CdpSnapshotElement, 'name' | 'tag' | 'role' | 'inputType'>,
): boolean {
  if (element.inputType === 'password') return true
  const isActionButton =
    element.tag === 'button' || element.role === 'button' || element.inputType === 'submit'
  return isActionButton && PAYMENT_BUTTON_PATTERN.test(element.name)
}

function renderElementRow(item: CdpSnapshotElement): string {
  const badges: string[] = []
  if (item.disabled) badges.push('disabled')
  if (item.checked === true) badges.push('checked')
  if (!item.inViewport) badges.push('offscreen')
  const valueSegment = item.value ? ` value=${JSON.stringify(item.value.slice(0, 40))}` : ''
  const badgeSegment = badges.length > 0 ? ` [${badges.join(',')}]` : ''
  return `${item.ref} [${item.role}] ${JSON.stringify(item.name)}${valueSegment}${badgeSegment} (x=${item.center.x}, y=${item.center.y})`
}

class BudgetedLineWriter {
  private readonly lines: string[] = []
  private usedBytes = 0

  pushUnchecked(line: string): void {
    const separatorBytes = this.lines.length === 0 ? 0 : 1
    this.lines.push(line)
    this.usedBytes += separatorBytes + Buffer.byteLength(line, 'utf8')
  }

  tryPush(line: string, byteCeiling: number): boolean {
    const separatorBytes = this.lines.length === 0 ? 0 : 1
    const nextBytes = this.usedBytes + separatorBytes + Buffer.byteLength(line, 'utf8')
    if (nextBytes > byteCeiling) return false
    this.lines.push(line)
    this.usedBytes = nextBytes
    return true
  }

  toString(): string {
    return this.lines.join('\n')
  }
}

/** 按视口优先顺序为元素分配 `@e1`、`@e2`... 编号，并在指定 UTF-8 字节预算内组装紧凑快照树。 */
export function buildNumberedSnapshot(
  raw: RawDomSnapshot,
  axSummaryLines: readonly string[],
  maxBytes = DEFAULT_SNAPSHOT_BUDGET,
): { elements: CdpSnapshotElement[]; tree: string; truncated: boolean } {
  const prioritized = [
    ...raw.elements.filter(item => item.inViewport),
    ...raw.elements.filter(item => !item.inViewport),
  ]
  const elements: CdpSnapshotElement[] = []
  for (let idx = 0; idx < prioritized.length; idx += 1) {
    const item = prioritized[idx]
    if (item) elements.push({ ...item, ref: `@e${idx + 1}` })
  }

  const writer = new BudgetedLineWriter()
  writer.pushUnchecked(`URL: ${raw.url}`)
  writer.pushUnchecked(`Title: ${raw.title || '(无标题)'}`)
  writer.pushUnchecked(`Viewport: ${raw.viewport.width}x${raw.viewport.height}`)
  if (raw.headings.length > 0) writer.pushUnchecked(`Headings: ${raw.headings.join(' | ')}`)
  writer.pushUnchecked('')
  writer.pushUnchecked('Interactive Elements:')

  let truncated = false
  for (const item of elements) {
    if (!writer.tryPush(renderElementRow(item), maxBytes - ELEMENT_BUDGET_RESERVE)) {
      truncated = true
      break
    }
  }
  if (!truncated && axSummaryLines.length > 0) {
    writer.pushUnchecked('')
    writer.pushUnchecked('Accessibility Landmarks:')
    for (const landmark of axSummaryLines) {
      if (!writer.tryPush(landmark, maxBytes - LANDMARK_BUDGET_RESERVE)) {
        truncated = true
        break
      }
    }
  }
  if (!truncated && raw.bodySnippet) {
    const excerptBlock = `\nPage Text Excerpt:\n${raw.bodySnippet}`
    if (!writer.tryPush(excerptBlock, maxBytes)) {
      truncated = true
    }
  }
  return { elements, tree: writer.toString(), truncated }
}

/** 从 CDP `Accessibility.getFullAXTree` 节点数组中提取紧凑语义地标摘要行。 */
export function summarizeAxTreeNodes(nodes: unknown): string[] {
  if (!Array.isArray(nodes)) return []
  const summary: string[] = []
  for (const node of nodes) {
    if (summary.length >= MAX_AX_LANDMARKS) break
    if (typeof node !== 'object' || node === null) continue
    const record = node as Record<string, unknown>
    const roleValue = (record.role as { value?: unknown } | undefined)?.value
    const nameValue = (record.name as { value?: unknown } | undefined)?.value
    if (typeof roleValue !== 'string' || !LANDMARK_ROLES.has(roleValue.toLowerCase())) continue
    const label = typeof nameValue === 'string' ? nameValue.trim().slice(0, 80) : ''
    summary.push(label ? `- ${roleValue}: ${label}` : `- ${roleValue}`)
  }
  return summary
}

/** 构造在指定坐标探测目标控件的只读脚本，用于在坐标点击前识别密码框或敏感支付按钮。 */
export function buildInspectPointElementScript(x: number, y: number): string {
  const rx = Math.round(x)
  const ry = Math.round(y)
  return `(() => {
    const target = document.elementFromPoint(${rx}, ${ry});
    if (!target) return null;
    const el = target.closest('button, input, a, [role="button"]') || target;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.type || el.getAttribute('type') || 'text').trim().toLowerCase() : undefined;
    const role = String(el.getAttribute('role') || (tag === 'button' ? 'button' : inputType || tag)).trim().toLowerCase();
    const name = String(el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('placeholder') || el.getAttribute('value') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    return { tag, role, name, inputType };
  })()`
}

/** 检查当前页面活跃焦点是否位于密码输入框的只读脚本，阻断无 ref 输入绕过密码交接。 */
export const CHECK_ACTIVE_ELEMENT_PASSWORD_SCRIPT = `(() => {
  const active = document.activeElement;
  if (!active || active.tagName !== 'INPUT') return false;
  return String(active.type || active.getAttribute('type') || '').trim().toLowerCase() === 'password';
})()`

/** 构造针对未聚焦后台视图的原生 value setter 补写脚本，仅在 `Input.insertText` 未落入输入框时生效。 */
export function buildFallbackInputScript(options: {
  hint: string | null
  x: number
  y: number
  text: string
  clear: boolean
}): string {
  const hintLiteral = JSON.stringify(options.hint)
  const textLiteral = JSON.stringify(options.text)
  const nextExpr = options.clear ? 'expected' : '(el.value || "") + expected'
  return `(() => {
    const hint = ${hintLiteral};
    const el = (hint && document.querySelector(hint)) || document.elementFromPoint(${options.x}, ${options.y});
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
    if (el.tagName === 'INPUT' && String(el.type || el.getAttribute('type') || '').trim().toLowerCase() === 'password') return;
    const expected = ${textLiteral};
    if (el.value && el.value.includes(expected)) return;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const nextValue = ${nextExpr};
    if (setter) setter.call(el, nextValue);
    else el.value = nextValue;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`
}

/** 构造在 `<select>` 下拉框上按值或展示文本切换选中项并触发变更事件的脚本。 */
export function buildSelectOptionScript(options: {
  hint: string | null
  x: number
  y: number
  value?: string
  label?: string
}): string {
  const hintLiteral = JSON.stringify(options.hint)
  const valueLiteral = JSON.stringify(options.value ?? null)
  const labelLiteral = JSON.stringify(options.label ?? null)
  return `(() => {
    const hint = ${hintLiteral};
    let select = hint ? document.querySelector(hint) : null;
    if (select && select.tagName !== 'SELECT') select = select.closest('select');
    if (!select) {
      const hit = document.elementFromPoint(${options.x}, ${options.y});
      select = hit && (hit.tagName === 'SELECT' ? hit : hit.closest('select'));
    }
    if (!select) {
      select = Array.from(document.querySelectorAll('select')).find(node => {
        const box = node.getBoundingClientRect();
        return ${options.x} >= box.left - 4 && ${options.x} <= box.right + 4 && ${options.y} >= box.top - 4 && ${options.y} <= box.bottom + 4;
      }) || null;
    }
    if (!select) return { ok: false, error: '目标元素不是下拉选择框 <select>' };
    const wantValue = ${valueLiteral};
    const wantLabel = ${labelLiteral};
    const matched = Array.from(select.options).find(opt =>
      (wantValue !== null && opt.value === wantValue) ||
      (wantLabel !== null && opt.text.trim() === wantLabel.trim())
    );
    if (!matched) return { ok: false, error: '未在下拉列表中找到匹配选项' };
    select.value = matched.value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selectedValue: matched.value, selectedLabel: matched.text.trim() };
  })()`
}
