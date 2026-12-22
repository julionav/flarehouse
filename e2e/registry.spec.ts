import { fixture } from '../scripts/bench/fixtures'
import { formats } from '../src/contract'
import { test, expect, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const owner = randomBytes(32).toString('hex')
let origin: string
let dir: string
let child: ChildProcess
test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flarehouse-browser-'))
  child = spawn('bun', ['src/local.ts'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PORT: '0',
      FLAREHOUSE_OWNER_TOKEN: owner,
      FLAREHOUSE_DATA_DIR: dir,
    },
  })
  origin = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (data: Buffer) => {
      const address = data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)
      if (address) resolve(address[0])
    })
    child.once('exit', () => reject(new Error('Test server stopped before listening')))
  })
  await mkdir('tmp/proof', { recursive: true })
})
test.afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit')
    child.kill()
    await stopped
  }
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function proof(page: Page, key: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    .toBe(true)
  await page.screenshot({ path: 'tmp/proof/' + key + '.png', animations: 'disabled' })
}
async function signIn(page: Page, key: string) {
  await page.goto(origin + '/app/')
  await page.locator('input[type=password]').fill(key)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Packages', exact: true })).toBeVisible()
}

test('marketing, copy self-host instructions and responsive entry to console', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  await page.goto(origin)
  await expect(page.locator('h1').first()).toBeVisible()
  await proof(page, 'site-light')
  await page
    .getByRole('button', { name: /copy self.host prompt/i })
    .first()
    .click()
  const repository = 'https://github.com/julionav/flarehouse'
  await expect(page.getByRole('link', { name: 'source on GitHub' })).toHaveAttribute('href', repository)
  const text = await readFile('public/self-host.txt', 'utf8')
  expect(text).toContain(repository)
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text.trim())
  await page.getByRole('link', { name: 'Inspect Go format' }).click()
  await expect(page.locator('#format-mount')).toHaveText('/go')
  await expect(page.locator('#format-snippet')).toContainText('GONOPROXY=none')
  await page.locator('[role=tab][data-format=go]').press('ArrowRight')
  await expect(page.locator('#format-mount')).toHaveText('/generic')
  for (const format of formats) {
    await page.locator('[role=tab][data-format="' + format + '"]').click()
    await expect(page.locator('#format-mount')).toHaveText(format === 'oci' ? '/v2' : '/' + format)
    await expect(page.locator('#format-snippet')).not.toContainText('--api-key')
  }
  await page.locator('#sim-package').fill('@team/sdk')
  await page.locator('#sim-action').selectOption('publish')
  await expect(page.locator('#sim-result')).toHaveText('Allow')
  await page.locator('#sim-package').fill('@team-other/sdk')
  await expect(page.locator('#sim-result')).toHaveText('Deny')
  await page.locator('#sim-package').fill('@team/sdk')
  await page.locator('#sim-action').selectOption('manage')
  await expect(page.locator('#sim-result')).toHaveText('Deny')
  await page.goto(origin)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await proof(page, 'site-mobile-dark')
  await page.locator('a[href="/app/"]').first().click()
  await expect(page.locator('input[type=password]')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Source code' })).toHaveAttribute('href', repository)
  await proof(page, 'login-mobile-dark')
})

test('owner finds a file, issues a reader grant and revokes its active session', async ({
  page,
  browser,
}) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const tokenName = 'Build reader'
  const packages = ['harbor/tools', 'other']
  for (const name of packages) {
    const res = await fetch(origin + '/generic/' + encodeURIComponent(name) + '/1.0.0/readme.txt', {
      method: 'PUT',
      body: 'local content',
      headers: { authorization: 'Bearer ' + owner },
    })
    expect(res.status).toBe(201)
  }
  await signIn(page, owner)
  const pkg = page.getByText('harbor/tools', { exact: true }).first()
  await expect(pkg).toBeVisible()
  await proof(page, 'packages')
  await page.getByRole('searchbox').fill('harbor')
  await expect(page.getByText('other', { exact: true })).toHaveCount(0)
  await pkg.click()
  await page.getByRole('tab', { name: /Files.*Integrity/i }).click()
  const downloadResult = page.waitForEvent('download')
  await page
    .getByRole('link', { name: /Download/i })
    .first()
    .click()
  const download = await downloadResult
  expect(await readFile(await download.path(), 'utf8')).toBe('local content')
  await proof(page, 'files')
  await expect(page.getByRole('link', { name: 'Source code' })).toBeVisible()
  await page.getByRole('link', { name: 'Tokens' }).click()
  await page.getByRole('button', { name: 'New token' }).click()
  await page.getByLabel('Token name').fill(tokenName)
  await page.getByLabel('Package pattern').fill('harbor/*')
  await proof(page, 'grants')
  await page.getByRole('button', { name: 'Create token', exact: true }).click()
  const reveal = page.getByRole('region', { name: 'New access token secret' })
  await expect(reveal).toBeVisible()
  const token = (await reveal.locator('code').textContent())!.trim()
  expect(token.length).toBeGreaterThan(40)
  await page.getByRole('button', { name: /saved it/i }).click()
  await expect(reveal).toBeHidden()
  await page.reload()
  const revoke = page.getByRole('button', { name: 'Revoke ' + tokenName })
  await expect(revoke).toBeVisible()
  expect((await page.locator('body').innerText()).includes(token)).toBe(false)
  const reader = await browser.newPage({ colorScheme: 'dark', reducedMotion: 'reduce' })
  try {
    await signIn(reader, token)
    await expect(reader.getByText('harbor/tools', { exact: true })).toBeVisible()
    await expect(reader.getByText('other', { exact: true })).toHaveCount(0)
    await expect(reader.getByRole('link', { name: 'Tokens' })).toHaveCount(0)
    await reader.setViewportSize({ width: 390, height: 844 })
    await proof(reader, 'reader-mobile-dark')
    await reader.getByText('harbor/tools', { exact: true }).click()
    await expect(reader.getByRole('heading', { name: 'harbor/tools' })).toBeVisible()
    await expect(reader.getByRole('button', { name: 'Manage release' })).toHaveCount(0)
    for (const view of [reader, page]) {
      const stored = await view.evaluate(() =>
        JSON.stringify([localStorage, sessionStorage, document.cookie, location.href]),
      )
      expect(stored.includes(token) || stored.includes(owner)).toBe(false)
    }
    await revoke.click()
    await page.getByRole('button', { name: 'Revoke token', exact: true }).click()
    await expect(revoke).toHaveCount(0)
    await reader.reload()
    await expect(reader.locator('input[type=password]')).toBeVisible()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page.locator('input[type=password]')).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await reader.close()
  }
})

test('manages releases across a live multi-format catalog', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  for (const format of formats) {
    const input = await fixture(format, 'demo', new Uint8Array(256))
    for (const op of input.uploads) {
      const res = await fetch(origin + op.path, {
        method: op.method,
        headers: {
          authorization: 'Bearer ' + owner,
          ...(op.contentType ? { 'content-type': op.contentType } : {}),
        },
        body: op.body,
      })
      expect(res.ok, await res.text()).toBe(true)
    }
  }
  await signIn(page, owner)
  const pkg = page.getByText('@bench/flarehousedemo', { exact: true })
  await expect(pkg).toBeVisible()
  await proof(page, 'catalog')
  await pkg.click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const manage = button('Manage release')
  await manage.click()
  await page.getByLabel('Tag name').fill('stable')
  await button('Set tag').click()
  await proof(page, 'manage-release')
  await button('Confirm set tag').click()
  await expect(page.locator('.tag-chip').filter({ hasText: 'stable' })).toBeVisible()
  await manage.click()
  await page.getByLabel('Tag name').fill('stable')
  await button('Remove tag').click()
  await button('Confirm remove tag').click()
  await expect(page.locator('.tag-chip').filter({ hasText: 'stable' })).toHaveCount(0)
  await manage.click()
  await button('Yank release').click()
  await button('Cancel').click()
  await button('Yank release').click()
  await button('Confirm yank release').click()
  const yanked = page.getByText('Version 1.0.0 is yanked', { exact: true })
  await expect(yanked).toBeVisible()
  await expect(manage).toHaveAttribute('aria-expanded', 'false')
  await manage.click()
  await button('Restore release').click()
  await button('Confirm restore release').click()
  await expect(manage).toHaveAttribute('aria-expanded', 'false')
  await expect(yanked).toHaveCount(0)
  expect(errors).toEqual([])
})

test('a second user in the same tab never sees cached owner packages', async ({ page }) => {
  const ownerHeaders = { authorization: 'Bearer ' + owner }
  for (const name of ['shared-package', 'owner-only-package']) {
    const res = await fetch(origin + '/generic/' + name + '/v1/test.txt', {
      method: 'PUT',
      body: name,
      headers: ownerHeaders,
    })
    expect(res.status).toBe(201)
  }
  const issue = await fetch(origin + '/api/tokens', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      name: 'scoped reader',
      expiresAt: null,
      grants: [{ format: 'generic', pattern: 'shared-package', actions: ['read'] }],
    }),
  })
  expect(issue.status).toBe(201)
  const { token } = (await issue.json()) as { token: string }
  await signIn(page, owner)
  await expect(page.getByText('owner-only-package', { exact: true })).toBeVisible()
  const signOut = page.getByRole('button', { name: 'Sign out' })
  await page.route(
    '**/api/session',
    (route) => (route.request().method() === 'DELETE' ? route.abort() : route.continue()),
    { times: 1 },
  )
  await signOut.click()
  await expect(page.getByRole('alert')).toContainText('Could not sign out')
  await signOut.click()
  await expect(page.locator('input[type=password]')).toBeVisible()
  await page.route('**/api/packages*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 150))
    await route.continue()
  })
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (document.body.innerText.includes('owner-only-package'))
        document.documentElement.dataset.staleOwner = 'true'
    })
    observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await page.locator('input[type=password]').fill(token)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByText('shared-package', { exact: true })).toBeVisible()
  await expect(page.getByText('owner-only-package', { exact: true })).toHaveCount(0)
  expect(await page.locator('html').getAttribute('data-stale-owner')).toBeNull()
})
