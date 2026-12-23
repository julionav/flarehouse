export interface PromptLoadResult {
  text: string
  source: 'live' | 'fallback'
}

export interface DeployStep {
  num: string
  title: string
  body: string
  cmd: string
}

export const CLOUDFLARE_STEPS: readonly DeployStep[] = [
  {
    num: 'STEP 01',
    title: 'Generate isolated production config',
    body: 'Creates unique Worker & R2 names in .flarehouse/deployment.json and a separate production secret in .flarehouse/cloudflare-secrets.json.',
    cmd: 'bun run setup --cloudflare',
  },
  {
    num: 'STEP 02',
    title: 'Bundle locally & verify tests',
    body: 'Dry-run the deployment locally and confirm the target with bun run wrangler whoami. Export CLOUDFLARE_ACCOUNT_ID before creating remote resources.',
    cmd: 'bun run deploy --dry-run && bun run test',
  },
  {
    num: 'STEP 03',
    title: 'Create private R2 bucket',
    body: 'Use a dedicated private bucket. Disable public access and set two-day expiry only for sessions/ and uploads/.',
    cmd: 'bun run wrangler r2 bucket create "$(bun -p \'require("./.flarehouse/deployment.json").bucket\')"',
  },
  {
    num: 'STEP 04',
    title: 'Deploy Worker & verify HTTPS',
    body: 'Deploys the Worker, private R2 binding, and owner secret together. Verify unauthenticated denial, scoped reads, and revocation over HTTPS.',
    cmd: 'bun run deploy',
  },
]

const FALLBACK_PROMPT = `Set up Flarehouse, a single-owner private artifact registry, from this local checkout. If the source is missing, clone https://github.com/julionav/flarehouse. Never use another repository or a similarly named npm package.

1. Read AGENTS.md, README.md, SECURITY.md and docs/self-host.md. Inspect the checkout and lockfile. Use Bun >= 1.4.4 and Node 22.12+ with a supported native toolchain. Keep all configuration local to this project.
2. Run bun install --frozen-lockfile, bun run setup, bun run build, bun run test and bun run test:local. Start bun run start on 127.0.0.1. Check /healthz, the landing page, /self-host.txt and /app/. Show me where to find the local owner token, never its value. Keep secrets out of chat, screenshots, logs, commits and command arguments.
3. Verify the local integration with bun run smoke generic npm mcp. Smoke tests create their own throwaway local database. Check that the largest expected publish request and unpacked archive fit the configured budgets and the target zone. For large npm packages also run bun run smoke npm-large. Report actual results and the local console URL.
4. Before remote changes, confirm my Cloudflare account, resource names, costs, and explicit permission to create resources and deploy. If approved, follow docs/self-host.md. Use a fresh private R2 bucket without public endpoints, a separate production owner secret and a unique Worker name. Keep the registry inaccessible until configured. Do not reuse my local token or change a global package manager config.
5. Verify access denial before login, scoped read permissions, credential revocation, HTTPS, cache behavior and the console. Report the URL, how I can safely rotate credentials, and rollback instructions. Never publish a package or expose a bucket without explicit permission.`

let cachedPrompt: PromptLoadResult | null = null
let inflight: Promise<PromptLoadResult> | null = null

function looksLikeHtml(text: string): boolean {
  const sample = text.trimStart().slice(0, 64).toLowerCase()
  return sample.startsWith('<!doctype') || sample.startsWith('<html')
}

export function getCachedPrompt(): PromptLoadResult | null {
  return cachedPrompt
}

export function loadSelfHostPrompt(forceRefresh = false): Promise<PromptLoadResult> {
  if (cachedPrompt && cachedPrompt.source === 'live' && !forceRefresh) {
    return Promise.resolve(cachedPrompt)
  }
  if (inflight && !forceRefresh) return inflight

  inflight = (async () => {
    try {
      const response = await fetch('/self-host.txt', {
        headers: { Accept: 'text/plain' },
        cache: 'no-cache',
      })
      if (response.ok) {
        const contentType = response.headers.get('content-type') ?? ''
        const trimmed = (await response.text()).trim()
        if (trimmed.length > 0 && !contentType.includes('text/html') && !looksLikeHtml(trimmed)) {
          cachedPrompt = { text: trimmed, source: 'live' }
          return cachedPrompt
        }
      }
    } catch {
      // Offline or local dev fallback when /self-host.txt is unreachable.
    } finally {
      inflight = null
    }
    return { text: FALLBACK_PROMPT, source: 'fallback' }
  })()

  return inflight
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall back to execCommand below.
    }
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.className = 'sr-only'
    document.body.appendChild(textarea)
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    const copied = document.execCommand('copy')
    document.body.removeChild(textarea)
    return copied
  } catch {
    return false
  }
}

export function renderCloudflareSteps(list: HTMLElement): void {
  if (list.childElementCount > 0) return
  for (const step of CLOUDFLARE_STEPS) {
    const li = document.createElement('li')
    li.className = 'step-card'
    const head = document.createElement('div')
    head.className = 'step-header'
    const num = document.createElement('span')
    num.className = 'step-num'
    num.textContent = step.num
    const h3 = document.createElement('h3')
    h3.textContent = step.title
    head.appendChild(num)
    head.appendChild(h3)

    const p = document.createElement('p')
    p.textContent = step.body

    const row = document.createElement('div')
    row.className = 'cmd-row'
    const code = document.createElement('code')
    code.textContent = step.cmd
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'code-copy'
    btn.dataset.copyCmd = step.cmd
    btn.textContent = 'Copy'
    row.appendChild(code)
    row.appendChild(btn)

    li.appendChild(head)
    li.appendChild(p)
    li.appendChild(row)
    list.appendChild(li)
  }
}
