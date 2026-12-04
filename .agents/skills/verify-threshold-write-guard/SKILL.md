---
name: verify-threshold-write-guard
description: "Check the Code Mode write guard for the threshold alert Apps (isPresetWrite) on generated calls against an oracle: every call a card makes is accepted, nothing else is, and every card's policy is recognised back with its threshold and kind. Use when changing src/threshold-alert/write-guard.ts, a preset's policy, name, recognise or WriteTarget in src/threshold-alert/presets.ts, src/threshold-alert/units.ts (policyNumber), or how the card computes its limit."
---

# Verify the threshold write guard

Code Mode lists the generated policy writes (`alerting_policies_*`) for the App only. App-only visibility hides them from the model but doesn't limit who calls them. So `isPresetWrite` (`src/threshold-alert/write-guard.ts`) serves only a call whose body is exactly what some preset's card builds, or a delete by id. If it refuses a card's own body, the card says "May have saved" for a write that was never sent (see `verify-mcp-apps-serving`, S5). If it accepts more, a host can write any policy.

The check runs the real guard and presets on generated calls (no dependency: a seeded PRNG) and compares each answer with an **oracle written from the promise**, not from the guard's code.

## The rules

| Rule          | Promise                                                                                                                                                                                                                                                                                                                              | Harm when broken                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| G1 complete   | Every create, Save and Undo a card makes is accepted, for every preset, account and address, at every limit the card can hold: the opening `summary.suggestedLimit`, a snapped slider value, or a plain integer from 1 to 10¹⁵ | The card's own write is refused and reads as "May have saved"                  |
| G2 sound      | A call is accepted only if it's a delete by id with no body, or a create (no `policy_id`) or update (with one) whose body equals `preset.policy(account, limit, email)` for some limit > 0 and email **address**, with no headers. The name may space the number as another host's Intl would ("1.5TB", a no-break space), never another number or a comma for the decimal mark. The oracle looks for such a pair among the body's own values and lists those renderings itself | Any policy, of any type, written through an App-only tool                      |
| G3 recognised | A card's policy, listed back, is recognised by its own preset with the card's threshold and the right kind (`monitor`, `billing`), also among its App's `related` presets, and never by a preset counting another unit                                                | The card's "Already on it" names the wrong setting or threshold, or misses one |

Each run checks 4,000 cards, each with 3 card calls, 9 structural variants and 3 random mutations.

These rules cover the call alone (`isPresetWrite`). Which policy an update or delete may touch is read from Cloudflare (`presetWriteRefusal` in `src/threshold-alert/write-target.ts`: the policy must be one the presets recognise, a 404 is served), so it is tested with the real reader in `tests/threshold-alert-write-target.test.ts`, not here.

## Run it

```sh
npx --no-install tsx .agents/skills/verify-threshold-write-guard/guard.check.ts            # about 1 s
npx --no-install tsx .agents/skills/verify-threshold-write-guard/guard.check.ts --seed 7 --cases 20000
```

Run it on every change to the covered code. Use a few more seeds after a change to `presets.ts` or `units.ts`. A failure prints the rule, the preset and the call. Rerun with the same `--seed` to reproduce it.

## A bug or a checking error

- **G1 fails:** take the limit and address from the message, build `preset.policy(...)`, and call `isPresetWrite` on it in a scratch script. If the guard refuses, that's a bug: the guard and the card disagree. A common cause is `recognise` reading back a value that `policy` then formats differently, such as rounding in `name` versus the stored limit. If the limit can't occur in the card, fix `cardLimit` here, and say which line of `usage-alert-app.tsx` shows it can't.
- **G2 fails with the guard accepting:** the call is in the message. If no card could send it, it's a bug. If a card could (a new field, a new preset), update the oracle in the same change as the preset, and say why.
- **G2 fails with the guard refusing:** first check that the oracle isn't too generous (it tries every number and string in the body). Then check whether the call is one a card makes. If it is, it's G1's bug.
- **G3 fails:** a preset's `recognise` changed. Check what `existingAlerts` would now show for that policy.
- Never narrow the generator to dodge a failure without saying why that input can't happen.

## What it leaves out, and what it found

- **By design, not checked:** an update or delete may name **any** `policy_id` on the account. The guard checks the body, not that the card made the policy. So a host able to call these App-only tools can delete any notification policy on the account, or overwrite one with a card-shaped body. AGENTS.md documents this ("or a delete by id"). Tightening it would need the server to know which policies a card created.
- The direct tools (`?codemode=false`) aren't guarded, by design.
- Limits are sampled, not exhaustive: about 12,000 limits per run across 1 to 10¹⁵ and three ways a card makes one.
- **Findings:** none. G1, G2 and G3 held on seeds 1 to 8 with 20,000 cards each, and on the default seed.

## Coverage record

| Rule        | Code                                                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1, G2      | `src/threshold-alert/write-guard.ts` (`isPresetWrite`, `settingOf`, `nameFits`, `canonical`; not `presetWriteRefusal`'s read), `parseLimitText` in `src/threshold-alert/limit-text.ts`, each preset's `policy`, `name` and `target` in `src/threshold-alert/presets.ts`, `policyNumber` in `src/threshold-alert/units.ts` |
| G3          | each preset's `recognise`, `recogniseAmong` in `presets.ts`; each App's `related` in `src/*/tool.ts` (copied into `RELATED` in `guard.check.ts`)                                                                    |
| `cardLimit` | the card's `limit` state and slider in `src/workers-usage-alert/app/usage-alert-app.tsx`; `snapTo`, `stepOf` in `src/threshold-alert/model.ts` |

**Sync commit: `a3301dc0`.** Check for drift with:

```sh
git diff --stat a3301dc0 -- src/threshold-alert/write-guard.ts src/threshold-alert/presets.ts src/threshold-alert/units.ts src/threshold-alert/model.ts src/workers-usage-alert/app/usage-alert-app.tsx src/workers-usage-alert/tool.ts src/r2-storage-alert/tool.ts
```

Move the sync commit forward only after you've read those changes, confirmed that the oracle, `cardLimit` and `RELATED` still describe them, and the check passes on several seeds.
