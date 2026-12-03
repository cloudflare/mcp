/**
 * Which policy a card's Save or Undo may touch. The body check
 * ({@link isPresetWrite}) is pure and runs anywhere; this reads the target
 * from Cloudflare first, so it runs only in the Worker. Server-only.
 */
import { z } from 'zod'
import { ApiReadError } from '../mcp-apps/api-read'
import type { ApiReader } from '../mcp-apps/api-read'
import { APP_TOOL_CALL_REFUSED } from '../mcp-apps/define'
import type { AppToolArguments } from '../mcp-apps/define'
import type { ListedSetting, ThresholdAlertPreset } from './presets'
import { isPresetWrite, WriteArgs } from './write-guard'

/** One policy, as `GET …/alerting/v3/policies/{policy_id}` answers, as far as recognising it needs. */
const OnePolicy = z.object({
  result: z.object({
    alert_type: z.string(),
    filters: z.record(z.string(), z.array(z.string())).optional()
  })
})

/** Code Mode's refusal of an update or delete of a policy no card of this App made. */
export const NOT_THIS_APPS_POLICY = (name: string): string =>
  `${name} is served here only for the MCP App views that write with it, and only on notification policies those views made. This policy is not one of them. Use execute for any other call.`

/**
 * Why Code Mode refuses this call to one of the presets' write tools, or
 * `undefined` to serve it. The body must be one a card builds
 * ({@link isPresetWrite}), and an update or delete must name a policy that
 * the same presets recognise: the guard reads it first, with the session's
 * read-only reader, so a card's Save or Undo can't be replayed on any other
 * policy (#421 review, write-guard.ts:61). A 404 is served: the write then
 * answers its own 404, which the card reads as already deleted, and nothing
 * can change. Any other failed read throws, and refuses the call with that
 * read's explained error.
 */
export async function presetWriteRefusal(
  presets: ReadonlyArray<ThresholdAlertPreset>,
  name: string,
  args: AppToolArguments,
  reader: ApiReader
): Promise<string | undefined> {
  const writers = presets.filter((preset) => isPresetWrite(preset, { name, arguments: args }))
  const parsed = WriteArgs.safeParse(args)
  if (writers.length === 0 || !parsed.success) {
    return APP_TOOL_CALL_REFUSED(name)
  }
  const { account_id: accountId, policy_id: policyId } = parsed.data.path
  if (policyId === undefined) {
    return undefined
  }
  let existing: z.output<typeof OnePolicy>
  try {
    existing = await reader.get(
      `/accounts/${encodeURIComponent(accountId)}/alerting/v3/policies/${encodeURIComponent(policyId)}`,
      OnePolicy
    )
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 404) {
      return undefined
    }
    throw error
  }
  const setting: ListedSetting = { target: 'alerting_policy', ...existing.result }
  // A Save keeps its preset: the body's preset must recognise the policy it replaces.
  return writers.some((preset) => preset.recognise(setting) !== null)
    ? undefined
    : NOT_THIS_APPS_POLICY(name)
}
