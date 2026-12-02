import { describe, expect, it } from 'vitest'
import { App } from '@modelcontextprotocol/ext-apps'
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client'
import { appCapabilities } from '../src/mcp-apps/app-shell/app-capabilities'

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

/** The `appCapabilities` an App built with `capabilities` sends in `ui/initialize`. */
async function initializeCapabilities(capabilities: ReturnType<typeof appCapabilities>) {
  const host = recordingHost()
  const app = new App({ name: 'test', version: '1.0.0' }, capabilities, { autoResize: false })
  // The host never answers, so connect() stays pending; the request is already sent.
  void app.connect(host.transport).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const initialize = host.sent.find((m) => 'method' in m && m.method === 'ui/initialize')
  await app.close()
  return initialize && 'params' in initialize ? initialize.params?.appCapabilities : undefined
}

describe('appCapabilities', () => {
  it('declares no display modes when the App names none', async () => {
    expect(appCapabilities(undefined)).toEqual({})
    expect(await initializeCapabilities(appCapabilities(undefined))).toEqual({})
  })

  it('sends the display modes the App names as availableDisplayModes in ui/initialize', async () => {
    expect(await initializeCapabilities(appCapabilities(['inline']))).toEqual({
      availableDisplayModes: ['inline']
    })
    expect(await initializeCapabilities(appCapabilities(['inline', 'fullscreen']))).toEqual({
      availableDisplayModes: ['inline', 'fullscreen']
    })
  })
})
