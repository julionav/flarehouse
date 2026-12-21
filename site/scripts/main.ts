import type { Action, Format } from '../../src/contract.ts'
import { evaluatesAllowed, FORMAT_SPECS, POLICY_PROFILES, type PolicyProfile } from './protocols.ts'
import { copyToClipboard, getCachedPrompt, loadSelfHostPrompt, renderCloudflareSteps } from './self-host.ts'

const THEME_KEY = 'flarehouse-site-theme'
type ThemeChoice = 'light' | 'dark'
type SelfHostTab = 'local' | 'cloudflare' | 'prompt'

const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null

function getEffectiveTheme(): ThemeChoice {
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'light' || explicit === 'dark') return explicit
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function initThemeToggle(): void {
  const button = $<HTMLButtonElement>('theme-toggle')
  const label = $('theme-label')
  if (!button || !label) return

  try {
    const saved = window.localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved
  } catch {
    // Ignore storage restriction errors.
  }

  const sync = (): void => {
    const active = getEffectiveTheme()
    const name = active === 'dark' ? 'Dark' : 'Light'
    label.textContent = name
    button.setAttribute('aria-pressed', active === 'dark' ? 'true' : 'false')
    button.setAttribute(
      'aria-label',
      `Color theme: ${name}. Switch to ${active === 'dark' ? 'light' : 'dark'}.`,
    )
  }

  sync()
  button.addEventListener('click', () => {
    const next: ThemeChoice = getEffectiveTheme() === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    try {
      window.localStorage.setItem(THEME_KEY, next)
    } catch {
      // Ignore storage restriction errors.
    }
    sync()
  })

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!document.documentElement.dataset.theme) sync()
  })
}

function wireTablist(tablist: HTMLElement, onActivate: (tab: HTMLButtonElement) => void): void {
  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  if (tabs.length === 0) return

  const activate = (tab: HTMLButtonElement) => {
    for (const button of tabs) button.tabIndex = button === tab ? 0 : -1
    onActivate(tab)
  }
  for (const button of tabs) button.tabIndex = button.getAttribute('aria-selected') === 'true' ? 0 : -1
  tablist.addEventListener('click', (event) => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="tab"]')
    if (btn && tablist.contains(btn)) activate(btn)
  })

  tablist.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement)
    if (idx === -1) return
    const nextIdx =
      event.key === 'ArrowRight'
        ? (idx + 1) % tabs.length
        : event.key === 'ArrowLeft'
          ? (idx - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : -1
    if (nextIdx === -1) return
    event.preventDefault()
    const target = tabs[nextIdx]
    if (target) {
      target.focus()
      activate(target)
    }
  })
}

function flashLabel(button: HTMLElement, text: string, fallback: string): void {
  const target = button.querySelector<HTMLElement>('[data-copy-label]') ?? button
  target.textContent = text
  window.setTimeout(() => {
    target.textContent = fallback
  }, 2000)
}

function initFormatExplorer(): (format: Format) => void {
  const tablist = $('format-tablist')
  const titleEl = $('format-title')
  const descEl = $('format-desc')
  const mountEl = $('format-mount')
  const authEl = $('format-auth')
  const storageEl = $('format-storage')
  const snippetLabelEl = $('format-snippet-label')
  const snippetEl = $('format-snippet')
  const copyBtn = $<HTMLButtonElement>('copy-format-snippet')
  const mountBody = $('mount-tbody')

  let activeFormat: Format = 'npm'
  const tabs = tablist ? Array.from(tablist.querySelectorAll<HTMLButtonElement>('[data-format]')) : []

  if (mountBody) {
    const names: Record<Format, string> = {
      npm: 'npm',
      cargo: 'Cargo',
      pypi: 'PyPI',
      oci: 'OCI',
      maven: 'Maven',
      nuget: 'NuGet',
      go: 'Go',
      generic: 'Generic',
    }
    mountBody.replaceChildren()
    for (const spec of Object.values(FORMAT_SPECS)) {
      const tr = document.createElement('tr')
      tr.dataset.jumpFormat = spec.id
      if (spec.id === 'npm') tr.dataset.active = 'true'
      for (const [value, mono] of [
        [names[spec.id], false],
        [spec.mount, true],
        [spec.auth, false],
        [spec.storage, false],
      ] as const) {
        const td = document.createElement('td')
        if (mono) td.className = 'mono'
        td.textContent = value
        tr.appendChild(td)
      }
      mountBody.appendChild(tr)
    }
  }

  const rows = mountBody
    ? Array.from(mountBody.querySelectorAll<HTMLTableRowElement>('tr[data-jump-format]'))
    : []

  const selectFormat = (formatId: Format): void => {
    if (!(formatId in FORMAT_SPECS)) return
    const spec = FORMAT_SPECS[formatId]
    activeFormat = spec.id

    for (const tab of tabs) {
      tab.setAttribute('aria-selected', tab.dataset.format === formatId ? 'true' : 'false')
      tab.tabIndex = tab.dataset.format === formatId ? 0 : -1
      tab.id = 'format-' + tab.dataset.format
      tab.setAttribute('aria-controls', 'format-panel')
    }
    $('format-panel')?.setAttribute('aria-labelledby', 'format-' + formatId)
    for (const row of rows) row.dataset.active = row.dataset.jumpFormat === formatId ? 'true' : 'false'

    if (titleEl) titleEl.textContent = spec.title
    if (descEl) descEl.textContent = spec.description
    if (mountEl) mountEl.textContent = spec.mount
    if (authEl) authEl.textContent = spec.auth
    if (storageEl) storageEl.textContent = spec.storage
    if (snippetLabelEl) snippetLabelEl.textContent = spec.snippetLabel
    if (snippetEl) snippetEl.textContent = spec.snippet
  }

  if (tablist) {
    wireTablist(tablist, (btn) => {
      const id = btn.dataset.format as Format | undefined
      if (id) selectFormat(id)
    })
  }

  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const ok = await copyToClipboard(FORMAT_SPECS[activeFormat].snippet)
      flashLabel(copyBtn, ok ? 'Copied' : 'Copy failed', 'Copy')
    })
  }

  document.addEventListener('click', (event) => {
    const jump = (event.target as Element | null)?.closest<HTMLElement>('[data-jump-format]')
    const id = jump?.dataset.jumpFormat as Format | undefined
    if (id && id in FORMAT_SPECS) selectFormat(id)
  })

  selectFormat('npm')
  return selectFormat
}

function initPolicyExplorer(): void {
  const tablist = $('policy-tablist')
  const summaryEl = $('policy-summary')
  const expiryEl = $('policy-expiry')
  const jsonEl = $('policy-json')
  const checksEl = $('policy-checks')
  const simFormat = $<HTMLSelectElement>('sim-format')
  const simPackage = $<HTMLInputElement>('sim-package')
  const simAction = $<HTMLSelectElement>('sim-action')
  const simResult = $('sim-result')
  if (!tablist || !summaryEl || !expiryEl || !jsonEl || !checksEl) return

  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[data-policy]'))
  let activeProfile: PolicyProfile = POLICY_PROFILES.ci

  const runSimulation = (): void => {
    if (!simFormat || !simPackage || !simAction || !simResult) return
    const allowed = evaluatesAllowed(
      activeProfile.grants,
      simFormat.value as Format,
      simPackage.value,
      simAction.value as Action,
    )
    simResult.className = `badge ${allowed ? 'badge-allow' : 'badge-deny'}`
    simResult.textContent = allowed ? 'Allow' : 'Deny'
  }

  const selectPolicy = (btn: HTMLButtonElement): void => {
    const id = btn.dataset.policy as PolicyProfile['id'] | undefined
    if (!id || !(id in POLICY_PROFILES)) return
    activeProfile = POLICY_PROFILES[id]

    for (const tab of tabs) tab.setAttribute('aria-selected', tab === btn ? 'true' : 'false')
    summaryEl.textContent = activeProfile.summary
    expiryEl.textContent = activeProfile.expiry
    jsonEl.textContent = JSON.stringify(activeProfile.grants, null, 2)

    checksEl.replaceChildren()
    for (const check of activeProfile.checks) {
      const li = document.createElement('li')
      const req = document.createElement('code')
      req.className = 'mono'
      req.textContent = check.request
      const badge = document.createElement('span')
      badge.className = `badge ${check.allowed ? 'badge-allow' : 'badge-deny'}`
      badge.textContent = check.note
        ? `${check.allowed ? 'Allow' : 'Deny'} · ${check.note}`
        : check.allowed
          ? 'Allow'
          : 'Deny'
      li.appendChild(req)
      li.appendChild(badge)
      checksEl.appendChild(li)
    }

    if (simFormat && simPackage && simAction) {
      simFormat.value = activeProfile.sample.format
      simPackage.value = activeProfile.sample.name
      simAction.value = activeProfile.sample.action
      runSimulation()
    }
  }

  wireTablist(tablist, selectPolicy)
  simFormat?.addEventListener('change', runSimulation)
  simPackage?.addEventListener('input', runSimulation)
  simAction?.addEventListener('change', runSimulation)
  if (tabs[0]) selectPolicy(tabs[0])
}

function initCopyDelegation(): void {
  const mcpSnippet = $('mcp-snippet')
  document.addEventListener('click', async (event) => {
    const target = event.target as Element | null
    const cmdBtn = target?.closest<HTMLButtonElement>('[data-copy-cmd]')
    if (cmdBtn) {
      const ok = await copyToClipboard(cmdBtn.dataset.copyCmd ?? '')
      flashLabel(cmdBtn, ok ? 'Copied' : 'Copy failed', 'Copy')
      return
    }
    const mcpBtn = target?.closest<HTMLButtonElement>('#copy-mcp-snippet')
    if (mcpBtn && mcpSnippet) {
      const ok = await copyToClipboard(mcpSnippet.textContent ?? '')
      flashLabel(mcpBtn, ok ? 'Copied' : 'Copy failed', 'Copy')
    }
  })
}

function initSelfHostWorkbench(): void {
  const tablist = $('selfhost-tablist')
  const panels: Record<SelfHostTab, HTMLElement | null> = {
    local: $('panel-local'),
    cloudflare: $('panel-cloudflare'),
    prompt: $('panel-prompt'),
  }
  const textarea = $<HTMLTextAreaElement>('self-host-textarea')
  const sourceStatus = $('prompt-source-status')
  const heroStatus = $('hero-copy-status')
  const workbenchStatus = $('workbench-copy-status')
  const selectAllBtn = $<HTMLButtonElement>('select-prompt-btn')
  const instructionsLink = $('open-instructions-link')
  if (!tablist || !textarea || !sourceStatus) return

  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[data-selfhost-tab]'))

  const announce = (message: string, state: 'ok' | 'warn' = 'ok'): void => {
    for (const el of [heroStatus, workbenchStatus]) {
      if (!el) continue
      el.textContent = message
      el.dataset.state = state
    }
  }

  const syncPromptBox = (text: string, source: 'live' | 'fallback'): void => {
    textarea.value = text
    sourceStatus.textContent =
      source === 'live'
        ? 'Loaded live from /self-host.txt. Review or copy manually below.'
        : 'Offline fallback shown (/self-host.txt loads automatically when served).'
  }

  const ensureLoaded = async (): Promise<{ text: string; source: 'live' | 'fallback' }> => {
    const res = await loadSelfHostPrompt()
    syncPromptBox(res.text, res.source)
    return res
  }

  const setActiveTab = (tabName: SelfHostTab): void => {
    for (const tab of tabs) {
      tab.setAttribute('aria-selected', tab.dataset.selfhostTab === tabName ? 'true' : 'false')
    }
    for (const [key, panel] of Object.entries(panels)) {
      panel?.classList.toggle('is-hidden', key !== tabName)
      const tab = tabs.find((t) => t.dataset.selfhostTab === key)
      if (tab) tab.tabIndex = key === tabName ? 0 : -1
    }
    if (tabName === 'cloudflare') {
      const list = $('cf-steps')
      if (list) renderCloudflareSteps(list)
    }
    if (tabName === 'prompt') void ensureLoaded()
  }

  wireTablist(tablist, (btn) => {
    const target = btn.dataset.selfhostTab as SelfHostTab | undefined
    if (target && target in panels) setActiveTab(target)
  })

  instructionsLink?.addEventListener('click', () => setActiveTab('local'))

  selectAllBtn?.addEventListener('click', () => {
    textarea.focus()
    textarea.select()
    announce('Prompt selected — press Ctrl+C or Cmd+C to copy.')
  })

  // Pre-warm /self-host.txt on hover, focus, or browser idle so click-to-copy is synchronous & instant.
  const prewarm = (): void => {
    void loadSelfHostPrompt().then((res) => syncPromptBox(res.text, res.source))
  }
  const copyButtons = document.querySelectorAll<HTMLButtonElement>('[data-copy-self-host]')
  for (const btn of copyButtons) {
    btn.addEventListener('pointerenter', prewarm, { once: true })
    btn.addEventListener('focus', prewarm, { once: true })
    btn.addEventListener('click', async () => {
      const cached = getCachedPrompt()
      const result = cached ?? (await ensureLoaded())
      if (cached) syncPromptBox(cached.text, cached.source)
      const copied = await copyToClipboard(result.text)
      if (copied) {
        flashLabel(btn, 'Copied prompt', 'Copy self-host prompt')
        announce(
          result.source === 'live'
            ? 'Copied /self-host.txt prompt to clipboard.'
            : 'Copied self-host prompt to clipboard (offline fallback).',
          'ok',
        )
        return
      }
      setActiveTab('prompt')
      $('self-host')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      textarea.focus()
      textarea.select()
      announce('Clipboard access blocked — prompt selected below for manual copy.', 'warn')
    })
  }

  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(prewarm, { timeout: 1500 })
  } else {
    globalThis.setTimeout(prewarm, 500)
  }
}

initThemeToggle()
initFormatExplorer()
initPolicyExplorer()
initCopyDelegation()
initSelfHostWorkbench()
