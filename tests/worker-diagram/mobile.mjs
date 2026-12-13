// Browser regression test for the shipped App. See docs/worker-diagram.md for the optional runner.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const [, , output, baseline] = process.argv
const { appHtml } = baseline
  ? await import(pathToFileURL(resolve(baseline)).href)
  : await import('../../src/worker-diagram/app-html.generated.ts')
const height = 640
const id = '30000000-0000-4000-8000-000000000001'
const date = '2026-11-10T00:00:00.000Z'

function diagram(dense) {
  const categories =
    'workerSettings logs traces deployment deployedBindings previews d1Names kvNames durableObjectNames deadLetters workersDev customDomains routes schedules incomingServices queues incomingTails outgoingTails resourceBindings emailTriggers'
  return {
    version: 1,
    source: 'cloudflare-api',
    requestId: id,
    fetchedAt: date,
    accountId: '0'.repeat(32),
    worker: {
      name: 'checkout',
      logs: 'disabled',
      traces: 'disabled',
      deployment: { id, createdOn: date, versions: [{ id, percentage: 100 }], omittedVersions: 0 }
    },
    coverage: Object.fromEntries(
      categories.split(' ').map((key) => [key, { state: 'complete', reads: 0 }])
    ),
    reads: { operations: 0 },
    relationships: [
      {
        kind: 'workersDev',
        endpoint: { kind: 'workersDev', hostname: 'checkout.example.workers.dev' },
        enabled: true
      },
      ...Array.from({ length: dense ? 5 : 1 }, (_, i) => ({
        kind: 'customDomain',
        endpoint: { kind: 'customDomain', hostname: `shop-${i}.example.com` },
        enabled: true
      })),
      {
        kind: 'serviceBinding',
        direction: 'outgoing',
        endpoint: { kind: 'worker', name: 'checkout' },
        bindingName: 'SELF'
      },
      ...Array.from({ length: dense ? 12 : 2 }, (_, i) => ({
        kind: 'resourceBinding',
        bindingName: dense ? `CHECKOUT_REGION_${i}` : i ? 'KV' : 'DB',
        endpoint: {
          kind: 'resource',
          resourceType: i % 2 ? 'kv' : 'd1',
          name: dense ? `orders-production-${i}` : i ? 'cart' : 'orders'
        }
      }))
    ]
  }
}

// Exercise the real bridge, including the transition from an auto-sized card to a fixed viewport.
function mount({ html, structuredContent, theme, fontSize, resizeAfterAck }) {
  const frame = document.querySelector('iframe')
  window.onmessage = ({ source, data: request }) => {
    if (source !== frame.contentWindow) return
    const send = (message) => source.postMessage({ jsonrpc: '2.0', ...message }, '*')
    if (request.method === 'ui/notifications/initialized') {
      send({ method: 'ui/notifications/tool-result', params: { structuredContent, content: [] } })
    }
    if (request.id == null) return
    let result = {}
    if (request.method === 'ui/initialize') {
      result = {
        protocolVersion: request.params.protocolVersion,
        hostInfo: { name: 'Fixture', version: '1' },
        hostCapabilities: { openLinks: {}, message: {} },
        hostContext: {
          theme,
          displayMode: 'inline',
          availableDisplayModes: ['inline', 'fullscreen'],
          styles: { variables: { '--font-text-sm-size': `${fontSize}px` } }
        }
      }
    } else if (request.method === 'ui/request-display-mode') {
      if (!resizeAfterAck) frame.style.height = ''
      result = { mode: 'fullscreen' }
    }
    send({ id: request.id, result })
  }
  frame.srcdoc = html
}

async function check(page, width, theme, dense = true, fontSize = 14) {
  await page.setViewportSize({ width, height })
  await page.setContent(
    `<meta name="viewport" content="width=device-width"><style>body{margin:0}iframe{border:none;width:100%;height:${height}px;display:block}</style><iframe></iframe>`
  )
  const structuredContent = diagram(dense)
  if (width === 375) {
    structuredContent.coverage.routes = { state: 'failed', reads: 1 }
    structuredContent.worker.name = 'checkout-production-north-america-secondary-worker'
  }
  // At the first three-column width, also exercise a host that resizes after the reply.
  const resizeAfterAck = width === 640
  await page.evaluate(mount, { html: appHtml, structuredContent, theme, fontSize, resizeAfterAck })
  const frame = page.frames()[1]
  const card = frame.locator('.wd')
  const button = (name) => frame.locator(`[data-disclosure="${name}"]`)
  async function capture(state, inline = false) {
    if (inline) {
      const size = await card.evaluate((el) => el.offsetHeight)
      await page.locator('iframe').evaluate((el, h) => (el.style.height = `${h}px`), size)
    }
    if (!baseline) {
      const clipped = await frame
        .locator(
          '.wd, button, .wd-health-name, .wd-b-name, .wd-b-target, .wd-fs-bname, .wd-fs-btarget'
        )
        .evaluateAll((nodes) =>
          nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className)
        )
      assert.deepEqual(clipped, [], `${width} ${state}: clipped ${clipped}`)
    }
    if (output) {
      // Let Chrome's transient blue tap highlight fade before taking the comparison.
      await page.waitForTimeout(350)
      const path = join(output, `${width}-${state}.png`)
      if (inline) await card.screenshot({ path })
      else await page.screenshot({ path })
    }
  }
  await frame.locator('.wd-footer-acts').waitFor()
  await capture('card', true)
  if (width === 375) {
    await button('coverage').tap()
    await capture('partial', true)
    await button('coverage').tap()
  }
  if (width < (baseline ? 440 : 520) && dense) {
    await button('traffic').tap()
    await capture('domains', true)
    if (!baseline) {
      const lastDomain = frame.getByText('shop-4.example.com')
      assert.ok(await lastDomain.isVisible())
      await button('traffic').tap()
      assert.ok(await lastDomain.isHidden())
      await button('traffic').tap()
    }
    await button('bindings').tap()
    await capture('expanded', true)
    assert.equal(await frame.locator('.wd-bind-item').count(), 13)
    await button('bindings').tap()
  }
  await frame.locator('[data-action="displayMode"]').tap()
  await frame.locator('.wd-fs-root').waitFor()
  if (resizeAfterAck) await page.locator('iframe').evaluate((el) => (el.style.height = ''))
  await capture('map')
  if (width < 904) {
    await frame
      .locator('.wd-fs-brow')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: 'start' }))
    await capture('bindings')
  }
  await button('open-coverage').tap()
  await frame.waitForFunction(() => document.activeElement.hasAttribute('data-insp-heading'))
  await capture('coverage')
  if (!baseline && width < 904) {
    const expectInspector = () =>
      frame.waitForFunction(() => {
        const heading = document.activeElement
        const { top, bottom } = heading.getBoundingClientRect()
        return heading.hasAttribute('data-insp-heading') && top >= 0 && bottom <= innerHeight - 100
      })
    await expectInspector()
    await button('toggle-inspector').tap()
    await expectInspector()
    await button('close-inspector').tap()
    await button('toggle-inspector').tap()
    await expectInspector()
    await frame.locator('.wd-fs-brow').first().tap()
    await expectInspector()
  }
  console.log(width, theme, fontSize)
}

if (output) await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
    timezoneId: 'UTC'
  })
  page.setDefaultTimeout(4000)
  for (const example of [
    [280, 'light'],
    [320, 'light', true, 16],
    [352, 'dark', false],
    [375, 'light'],
    [390, 'dark'],
    [439, 'light'],
    [440, 'light'],
    [519, 'light'],
    [520, 'dark'],
    [600, 'dark'],
    [640, 'light'],
    [904, 'light', false],
    [1024, 'light', false]
  ]) {
    await check(page, ...example)
  }
} finally {
  await browser.close()
}
