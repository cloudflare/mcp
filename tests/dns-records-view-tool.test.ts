import { describe, expect, it } from 'vitest'
import { App } from '@modelcontextprotocol/ext-apps'
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client'
import { DNS_RECORDS_VIEW_TOOL, registerViewTool, showing } from '../src/dns-records/app/view-tool'

/** A host that records what the App sends and never answers. */
function recordingHost() {
  const sent: Array<JSONRPCMessage> = []
  const transport: Transport = {
    start: async () => undefined,
    send: async (message) => {
      sent.push(message)
    },
    close: async () => undefined
  }
  return { sent, transport }
}

const extra = {} as Parameters<NonNullable<App['oncalltool']>>[1]

describe('dns_records_view', () => {
  it('is declared in ui/initialize when registered before the view connects', async () => {
    // Arrange
    const host = recordingHost()
    const app = new App({ name: 'test', version: '1.0.0' }, {}, { autoResize: false })
    registerViewTool(app)

    // Act
    void app.connect(host.transport).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await app.close()

    // Assert
    const initialize = host.sent.find((m) => 'method' in m && m.method === 'ui/initialize')
    expect(initialize && 'params' in initialize && initialize.params?.appCapabilities).toEqual({
      tools: { listChanged: true }
    })
  })

  it('is listed as a read-only tool and answers with what the view shows', async () => {
    // Arrange
    const app = new App({ name: 'test', version: '1.0.0' }, {}, { autoResize: false })
    registerViewTool(app)

    // Act
    const listed = await app.onlisttools!({}, extra)
    const before = await app.oncalltool!({ name: DNS_RECORDS_VIEW_TOOL }, extra)
    showing('The user is looking at example.com in the DNS records view: every record; 2 records.')
    const after = await app.oncalltool!({ name: DNS_RECORDS_VIEW_TOOL }, extra)

    // Assert
    expect(listed.tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      [DNS_RECORDS_VIEW_TOOL, true]
    ])
    expect(before.content).toEqual([
      { type: 'text', text: 'The DNS records view has nothing on screen yet.' }
    ])
    expect(after.content).toEqual([
      {
        type: 'text',
        text: 'The user is looking at example.com in the DNS records view: every record; 2 records.'
      }
    ])
  })
})
