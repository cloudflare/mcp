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
import type { ThresholdAlertPreset } from './presets'
import { isCardPolicy, isPresetWrite, WriteArgs } from './write-guard'

/** One policy, as `GET …/alerting/v3/policies/{policy_id}` answers: `isCardPolicy` reads the rest. */
const OnePolicy = z.object({ result: z.unknown() })

/** Code Mode's refusal of an update or delete of a policy no card of this App made. */
export const NOT_THIS_APPS_POLICY = (name: string): string =>
  `${name} is served here only for the MCP App views that write with it, and only on notification policies those views made. This policy is not one of them. Use execute for any other call.`

/**
 * Why Code Mode refuses this call to one of the presets' write tools, or
 * `undefined` to serve it. The body must be one a card builds
 * ({@link isPresetWrite}), and an update or delete must name a policy one
 * of those presets' cards made ({@link isCardPolicy}): the guard reads it first, with the session's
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
  // A Save keeps its preset: the policy it replaces must be one the body's preset's card made.
  return writers.some((preset) => isCardPolicy(preset, accountId, existing.result))
    ? undefined
    : NOT_THIS_APPS_POLICY(name)
}
