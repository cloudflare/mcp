import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'

const target = 'MCP Events sub_' + 'a'.repeat(64)
const other = 'MCP Events sub_' + 'b'.repeat(64)
const base = 'https://api.cloudflare.com/client/v4/accounts/fixture/alerting/v3'
const removed = new Set()
const scenario = process.env.SCENARIO

const server = setupServer(
  http.get(`${base}/*`, ({ request }) => {
    const path = new URL(request.url).pathname
    const id = path.endsWith('/policies') ? 'policy' : 'webhook'
    const result = [{ id: 'other', name: other }]
    if (scenario !== 'absent' && !removed.has(id)) {
      result.push({ id, name: target })
    }
    if (scenario === 'incomplete') {
      return HttpResponse.json({ success: true, result, result_info: { total_pages: 21 } })
    }
    return HttpResponse.json({ success: true, result })
  }),
  http.delete(`${base}/*`, ({ request }) => {
    const id = new URL(request.url).pathname.split('/').pop()
    console.log('DELETE', id)
    if (scenario === 'denied') {
      return HttpResponse.json({ success: false }, { status: 403 })
    }
    if (scenario === 'rejected') {
      return HttpResponse.json({ success: false })
    }
    if (scenario !== 'retained') {
      removed.add(id)
    }
    return HttpResponse.json({ success: true, result: { id } })
  })
)
server.listen({ onUnhandledRequest: 'error' })
