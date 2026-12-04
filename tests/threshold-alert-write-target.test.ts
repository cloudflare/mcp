import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { DIRECT_CONNECTION } from '../src/api-permissions'
import type { AuthProps } from '../src/auth/types'
import { ApiReadError, apiReader } from '../src/mcp-apps/api-read'
import { APP_TOOL_CALL_REFUSED } from '../src/mcp-apps/define'
import { ScopeChallenge } from '../src/scope-challenge'
import {
  R2_STORAGE_BILLING,
  WORKERS_REQUESTS_BILLING,
  WORKERS_REQUESTS_MONITOR
} from '../src/threshold-alert/presets'
import { NOT_THIS_APPS_POLICY, presetWriteRefusal } from '../src/threshold-alert/write-target'
import { API_BASE, cfError, cfSuccess } from './helpers/cloudflare-api'
import { server } from './setup/msw'

// The write guard's target check (#421 review, sandmich and sam-huckaby on
// write-guard.ts:61): a card's Save or Undo body is only served on a policy
// this App's presets recognise, read first with the session's read-only reader.

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const POLICY = '0da2b59e-f118-439d-8097-bdfb215203c9'
const props: AuthProps = {
  type: 'account_token',
  accessToken: 'app-token',
  account: { id: ACCOUNT, name: 'Apps Co' }
}
const PRESETS = [WORKERS_REQUESTS_MONITOR, WORKERS_REQUESTS_BILLING, R2_STORAGE_BILLING]
const [, update, remove] = WORKERS_REQUESTS_MONITOR.target.tools
const monitorBody = WORKERS_REQUESTS_MONITOR.policy(ACCOUNT, 5e7, 'a@b.co')
const billingBody = WORKERS_REQUESTS_BILLING.policy(ACCOUNT, 5e7, 'a@b.co')
const r2Body = R2_STORAGE_BILLING.policy(ACCOUNT, 2e12, 'a@b.co')
const FOREIGN = { alert_type: 'http_alert_origin_error', filters: { zones: ['z'] } }

const reader = () =>
  apiReader(
    { props, connection: DIRECT_CONNECTION, scopeChallenge: new ScopeChallenge(undefined) },
    new AbortController().signal,
    'test'
  )

/** Answer the policy GET with `policy` (its alert_type and filters), and record the paths read. */
function existing(policy: object, read: Array<string> = []) {
  server.use(
    http.get(`${API_BASE}/accounts/${ACCOUNT}/alerting/v3/policies/:id`, ({ request }) => {
      read.push(new URL(request.url).pathname)
      return HttpResponse.json(cfSuccess({ id: POLICY, name: 'x', enabled: true, ...policy }))
    })
  )
  return read
}

const refusal = (name: string, args: Record<string, unknown>) =>
  presetWriteRefusal(PRESETS, name, args, reader())
const path = { account_id: ACCOUNT, policy_id: POLICY }

describe('the write guard reads the policy an update or delete targets', () => {
  it('serves a Save on a policy its own preset made', async () => {
    const read = existing(monitorBody)
    expect(await refusal(update, { path, body: monitorBody })).toBeUndefined()
    expect(read).toEqual([`/client/v4/accounts/${ACCOUNT}/alerting/v3/policies/${POLICY}`])
  })

  it('serves an Undo on a policy any of its presets made', async () => {
    existing(r2Body)
    expect(await refusal(remove, { path })).toBeUndefined()
  })

  it('serves a Save and an Undo on policies exactly as a real GET returned them (review, round 3)', async () => {
    // Recorded from Cloudflare after a card's Save, with the id, account and email replaced: the
    // filters come back with their keys sorted, and id, created and modified are added.
    const stored = {
      monitor: {
        id: POLICY,
        name: 'Workers requests over 800T in 7 days',
        enabled: true,
        alert_type: 'custom_analytics',
        mechanisms: { email: [{ id: 'owner@example.com' }] },
        created: '2026-12-04T19:17:44.90692Z',
        modified: '2026-12-04T19:17:46.817211Z',
        filters: {
          alert_trigger_preferences: ['threshold'],
          alert_trigger_preferences_operator: ['>='],
          alert_trigger_preferences_short_window: ['168h'],
          alert_trigger_preferences_value: ['800000000000000'],
          execution_interval: ['1h'],
          selectors: [
            `SELECT COUNT(*) AS value\nFROM events.workersInvocations\nWHERE accountTag = '${ACCOUNT}'\n  AND timestamp >= NOW() - INTERVAL '7' DAY`
          ],
          source: ['sql_api']
        },
        alert_interval: '168h'
      },
      r2: {
        id: POLICY,
        name: 'Billed R2 storage over 800 TB',
        enabled: true,
        alert_type: 'billing_usage_alert',
        mechanisms: { email: [{ id: 'owner@example.com' }] },
        created: '2026-12-04T19:17:49.844689Z',
        modified: '2026-12-04T19:17:52.794321Z',
        filters: { limit: ['800000000000000'], product: ['r2_storage'] }
      }
    }
    for (const [preset, policy] of [
      [WORKERS_REQUESTS_MONITOR, stored.monitor],
      [R2_STORAGE_BILLING, stored.r2]
    ] as const) {
      // The card builds the same policy, so the recording is what its own Save leaves behind.
      const { id: _id, created: _c, modified: _m, ...asStored } = policy
      expect(asStored).toEqual(preset.policy(ACCOUNT, 8e14, 'owner@example.com'))
      existing(policy)
      const [, save, undo] = preset.target.tools
      const body = preset.policy(ACCOUNT, 9e14, 'owner@example.com')
      expect(await refusal(save, { path, body })).toBeUndefined()
      expect(await refusal(undo, { path })).toBeUndefined()
    }
  })

  it('refuses a Save body on a policy no card made', async () => {
    existing(FOREIGN)
    expect(await refusal(update, { path, body: monitorBody })).toBe(NOT_THIS_APPS_POLICY(update))
  })

  it('refuses a delete of a policy no card made', async () => {
    existing(FOREIGN)
    expect(await refusal(remove, { path })).toBe(NOT_THIS_APPS_POLICY(remove))
  })

  it("refuses a Save that would turn one preset's policy into another's", async () => {
    existing(monitorBody)
    expect(await refusal(update, { path, body: billingBody })).toBe(NOT_THIS_APPS_POLICY(update))
    existing(billingBody)
    expect(await refusal(update, { path, body: r2Body })).toBe(NOT_THIS_APPS_POLICY(update))
  })

  it('serves a card policy as Cloudflare stores it, also once the dashboard disabled it', async () => {
    const stored = {
      ...monitorBody,
      description: '',
      created: '2026-12-01T00:00:00Z',
      modified: '2026-12-01T00:00:00Z',
      mechanisms: { ...monitorBody.mechanisms, webhooks: [], pagerduty: [] }
    }
    existing(stored)
    expect(await refusal(update, { path, body: monitorBody })).toBeUndefined()
    existing({ ...stored, enabled: false })
    expect(await refusal(remove, { path })).toBeUndefined()
  })

  it('refuses a policy of the same kind that no card made (review, round 2)', async () => {
    // A hand-made monitor on the same dataset that pages PagerDuty: same kind, not a card's.
    existing({
      ...monitorBody,
      name: 'Workers on fire',
      mechanisms: { pagerduty: [{ id: 'pd-1' }] }
    })
    expect(await refusal(remove, { path })).toBe(NOT_THIS_APPS_POLICY(remove))
    // A dashboard billing alert routed to a webhook: a PUT would replace that routing with one email.
    existing({ ...billingBody, mechanisms: { webhooks: [{ id: 'wh-1' }] } })
    expect(await refusal(update, { path, body: billingBody })).toBe(NOT_THIS_APPS_POLICY(update))
  })

  it('refuses a card-like policy with another selector, a second recipient or a name for another threshold', async () => {
    const filters = monitorBody.filters as Record<string, ReadonlyArray<string>>
    const selectors = filters.selectors ?? []
    for (const policy of [
      { ...monitorBody, filters: { ...filters, selectors: [`${selectors[0]} -- edited`] } },
      { ...monitorBody, mechanisms: { email: [{ id: 'a@b.co' }, { id: 'c@d.co' }] } },
      { ...monitorBody, name: monitorBody.name.replace('50M', '60M') }
    ]) {
      existing(policy)
      expect(await refusal(remove, { path })).toBe(NOT_THIS_APPS_POLICY(remove))
    }
  })

  it('serves a write to a policy that is gone, so the card reads its own 404 as already deleted', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/alerting/v3/policies/:id`, () =>
        HttpResponse.json(cfError([{ code: 1000, message: 'Policy not found' }]), { status: 404 })
      )
    )
    expect(await refusal(remove, { path })).toBeUndefined()
    expect(await refusal(update, { path, body: monitorBody })).toBeUndefined()
  })

  it('refuses with the read’s own error when Cloudflare refuses the read', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/alerting/v3/policies/:id`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const failed = await refusal(remove, { path }).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(ApiReadError)
    expect(failed instanceof ApiReadError && failed.status).toBe(403)
  })

  it('reads nothing for a create, or for a body no card builds', async () => {
    // No handler: MSW fails any request.
    expect(
      await refusal(WORKERS_REQUESTS_MONITOR.target.tools[0], {
        path: { account_id: ACCOUNT },
        body: monitorBody
      })
    ).toBeUndefined()
    expect(await refusal(update, { path, body: { ...monitorBody, enabled: false } })).toBe(
      APP_TOOL_CALL_REFUSED(update)
    )
  })

  it('reads the id as one path segment', async () => {
    const read = existing(monitorBody)
    await refusal(remove, { path: { account_id: ACCOUNT, policy_id: '../../../user' } }).catch(
      () => {}
    )
    expect(read).toEqual([
      `/client/v4/accounts/${ACCOUNT}/alerting/v3/policies/..%2F..%2F..%2Fuser`
    ])
  })
})
