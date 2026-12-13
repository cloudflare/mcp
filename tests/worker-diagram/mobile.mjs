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

function scenario(name) {
  const data = diagram(false)
  data.relationships = []
  const resource = (resourceType, bindingName, endpoint) => ({
    kind: 'resourceBinding',
    bindingName,
    endpoint: { kind: 'resource', resourceType, ...endpoint }
  })
  const queue = { kind: 'queue', id: 'q1', name: 'image-ingest-production' }
  switch (name) {
    case 'empty':
      data.worker = { name: 'new-worker' }
      break
    case 'events':
      data.worker.name = 'image-processor'
      data.worker.logs = 'enabled'
      data.relationships = [
        { kind: 'queue', direction: 'incoming', endpoint: queue },
        {
          kind: 'queue',
          direction: 'outgoing',
          bindingName: 'RESIZE',
          endpoint: { ...queue, id: 'q2', name: 'resize-jobs' }
        },
        {
          kind: 'deadLetter',
          source: { id: queue.id, name: queue.name },
          endpoint: { ...queue, id: 'q3', name: 'failed-image-jobs' }
        },
        { kind: 'tail', direction: 'outgoing', endpoint: { kind: 'worker', name: 'log-drain' } },
        { kind: 'tail', direction: 'incoming', endpoint: { kind: 'worker', name: 'upload-edge' } },
        {
          kind: 'serviceBinding',
          direction: 'incoming',
          bindingName: 'TRANSFORM',
          endpoint: { kind: 'worker', name: 'media-api' }
        },
        { kind: 'schedule', endpoint: { kind: 'schedule', cron: '*/15 * * * *' } },
        resource('r2', 'ORIGINALS', { name: 'image-archive' })
      ]
      break
    case 'canary': {
      const versions = [90, 10].map((percentage, i) => ({
        percentage,
        id: `${i + 1}${id.slice(1)}`
      }))
      data.worker.deployment.versions = versions
      data.worker.traces = 'enabled'
      data.relationships = [
        {
          kind: 'workersDev',
          endpoint: { kind: 'workersDev', hostname: 'checkout.example.workers.dev' },
          enabled: false
        },
        ...['shop.example.com/api/*', 'shop.example.com/cart/*'].map((pattern) => ({
          kind: 'route',
          endpoint: { kind: 'route', zoneId: 'zone', pattern }
        })),
        {
          kind: 'preview',
          endpoint: { kind: 'preview', url: 'https://canary-checkout.example.workers.dev/' },
          enabled: 'enabled',
          deployedVersion: versions[1]
        },
        {
          ...resource('workflow', 'ORDERS', { name: 'fulfil-order' }),
          deployedVersion: versions[1]
        }
      ]
      break
    }
    case 'resources':
      data.worker.name = 'search-indexer'
      data.relationships = [
        resource('durableObject', 'SHARDS', { className: 'IndexShard', name: 'shards' }),
        resource('vectorize', 'INDEX', { name: 'product-embeddings' }),
        resource('analyticsEngine', 'EVENTS', { name: 'query_events' }),
        resource('hyperdrive', 'ORIGIN', { name: 'catalog-primary' }),
        resource('ai', 'AI', {}),
        resource('browser', 'BROWSER', {}),
        resource('assets', 'ASSETS', {}),
        resource('email', 'NOTIFY', {}),
        resource('other', 'LOADER', { bindingType: 'worker_loader' })
      ]
      break
    case 'unresolved':
      data.coverage.kvNames = { state: 'failed', reads: 1 }
      data.coverage.incomingServices = { state: 'failed', reads: 1 }
      data.relationships = [
        resource('kv', 'CACHE', { id: 'abcd'.repeat(8) }),
        resource('d1', 'ORDERS', { name: 'orders' })
      ]
      break
    case 'long':
      data.worker.name = 'production-international-checkout-routing-and-settlement-service'
      data.relationships = [
        {
          kind: 'route',
          endpoint: {
            kind: 'route',
            pattern: `international.example.com/${'a'.repeat(60)}/*`,
            zoneId: 'zone'
          }
        },
        resource('r2', 'INTERNATIONAL_CHECKOUT_SETTLEMENT_DOCUMENTS', {
          name: 'internationalcheckoutsettlementarchiveprimary'
        }),
        {
          kind: 'serviceBinding',
          direction: 'incoming',
          bindingName: 'ORDERS',
          endpoint: { kind: 'worker', name: 'internationalcheckoutsettlementgatewayprimary' }
        }
      ]
      break
    default:
      throw new Error(name)
  }
  return data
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

// Run inside the frame. Check actual layout boxes, not CSS declarations or screenshots.
function layoutProblems() {
  const problems = new Set()
  for (const el of document.querySelectorAll('.wd, .wd *')) {
    if (!el.clientWidth || el.closest('svg')) continue
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
      problems.add(`clipped: ${el.className}`)
    if (el.matches('button') && (el.offsetWidth < 44 || el.offsetHeight < 44))
      problems.add(`small tap target: ${el.className}`)
  }
  if (document.querySelector('.wd-shelled')) {
    const arrows = document.querySelectorAll('.wd-connector')
    if (arrows.length !== 2) problems.add('missing connector')
    for (const arrow of arrows) {
      const box = arrow.getBoundingClientRect()
      const from = arrow.previousElementSibling.getBoundingClientRect()
      const to = arrow.nextElementSibling.getBoundingClientRect()
      if (!box.height || box.top - from.bottom < 4 || to.top - box.bottom < 4)
        problems.add('connector touches node')
    }
  }
  // Each SVG path may contain several wires and arrowheads. Sample the stroke against
  // every shell, including intermediate nodes, in the same coordinate system.
  const boxes = Array.from(
    document.querySelectorAll('[data-fl], [data-fs-in], [data-fs-worker], [data-fs-out]'),
    (el) => el.getBoundingClientRect()
  )
  const paths = document.querySelectorAll('.wd-fl-wire, .wd-fs-wire-path')
  const stage = document.querySelector('.wd-fs-stage')
  if ((document.querySelector('.wd-fl') || stage?.clientWidth >= 640) && !paths.length)
    problems.add('missing wires')
  for (const path of paths) {
    const transform = path.getScreenCTM()
    const length = path.getTotalLength()
    const margin = 4 + parseFloat(getComputedStyle(path).strokeWidth) / 2
    for (let i = 0; i <= Math.ceil(length); i++) {
      const { x, y } = path.getPointAtLength(Math.min(i, length)).matrixTransform(transform)
      if (
        boxes.some(
          (b) =>
            x > b.left - margin &&
            x < b.right + margin &&
            y > b.top - margin &&
            y < b.bottom + margin
        )
      ) {
        problems.add(`wire touches node at ${x},${y}`)
        break
      }
    }
  }
  return [...problems]
}

async function check(page, width, theme, dense = true, fontSize = 14, name) {
  await page.setViewportSize({ width, height })
  await page.setContent(
    `<meta name="viewport" content="width=device-width"><style>body{margin:0}iframe{border:none;width:100%;height:${height}px;display:block}</style><iframe></iframe>`
  )
  const structuredContent = name ? scenario(name) : diagram(dense)
  const label = name ? `${name}-${width}` : width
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
      const problems = await frame.evaluate(layoutProblems)
      assert.deepEqual(problems, [], `${label} ${state}: ${problems}`)
    }
    if (output) {
      // Let Chrome's transient blue tap highlight fade before taking the comparison.
      await page.waitForTimeout(350)
      const path = join(output, `${label}-${state}.png`)
      if (inline) await card.screenshot({ path })
      else await page.screenshot({ path })
    }
  }
  await frame.locator('.wd-footer-acts').waitFor()
  await capture('card', true)
  if (!baseline && name === 'events' && width === 390) {
    // Change the same card in place, rather than remounting it at the new width.
    for (const next of [520, 519, width]) {
      await page.setViewportSize({ width: next, height })
      await frame
        .locator(next < 520 ? '.wd-shelled' : '.wd-fl-wire')
        .first()
        .waitFor()
      await capture(`resized-${next}`, true)
    }
  }
  if (width === 375) {
    await button('coverage').tap()
    await capture('partial', true)
    await button('coverage').tap()
  }
  if (name && width < (baseline ? 440 : 520)) {
    for (const action of ['traffic', 'bindings', 'coverage']) {
      if (await button(action).isVisible()) {
        await button(action).tap()
        await capture(action + '-open', true)
      }
    }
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
  if (name) {
    const binding = frame.locator('.wd-fs-brow').first()
    if (await binding.isVisible()) {
      await binding.tap()
      await frame.waitForFunction(() => document.activeElement.hasAttribute('data-insp-heading'))
      await capture('selected')
    }
    console.log(label, theme, fontSize)
    return
  }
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
  for (const name of ['empty', 'events', 'canary', 'resources', 'unresolved', 'long']) {
    for (const width of [280, 360, 390, 519, 520, 640]) {
      await check(
        page,
        width,
        width === 390 ? 'dark' : 'light',
        false,
        width === 280 ? 16 : 14,
        name
      )
    }
  }
  for (const example of [
    [280, 'light'],
    [320, 'light', true, 16],
    [352, 'dark', false],
    [360, 'light', false],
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
