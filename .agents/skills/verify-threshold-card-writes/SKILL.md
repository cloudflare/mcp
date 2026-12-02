---
name: verify-threshold-card-writes
description: "Model-check the threshold alert card's writes (Create, Save, Undo, the spending limit's tick) against Cloudflare, with TLA+. Use when changing src/threshold-alert/form.ts, src/threshold-alert/create.ts, the write glue in src/workers-usage-alert/app/usage-alert-app.tsx (submit, onUndo, step, Edit, the caution tick), a preset's WriteTarget in presets.ts, or the retry rule in callForgeTool (src/tools/forge-tools.ts)."
---

# Verify the threshold card's writes

The card in `src/workers-usage-alert/app/usage-alert-app.tsx` creates a notification policy or a Workers spend policy when the user clicks, then lets them Save a new threshold on it or Undo it. Every answer from Cloudflare can be done, refused, or lost, and a lost answer can mean the write went through. The card and the model are told what happened. This check explores **every order of clicks and answers** up to 2 created settings and version 3, and asks whether what the card shows is still true.

## The rules

Each is one INVARIANT in `model/CardWrites.tla`. The reader's sentence first, then the harm.

| Rule                      | The card promises                                                                                                                       | Harm when broken                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `OnMeansOn`               | "Alert on", or "Didn't delete … still on" (and the model's "it still exists"), means the setting exists                                 | The user and the model believe a spending limit or alert protects them when it's gone              |
| `DeletedMeansNothingLeft` | "Deleted. Nothing will happen at the line" (and the model's "no alert from this card exists now"), means nothing this card made is left | An alert keeps emailing, or a limit keeps stopping Workers, after the card said none exists        |
| `TryAgainCanWork`         | "Didn't save … Try again" after a Save can succeed                                                                                      | The card is stuck: every Try again is refused, and Undo is unreachable from there                  |
| `RefusedMeansUnchanged`   | "Didn't save: the X wasn't changed" means Cloudflare still holds what the card last saved                                               | The new threshold is live while the card says it isn't (the form's own headline rule in `form.ts`) |
| `NoSilentDuplicate`       | The card makes at most one setting unless the user clicked "Create anyway"                                                              | Two alerts or two limits from one card, without a warning                                          |
| `NoUntoldOrphan`          | Every setting at Cloudflare is the one the card holds, or the model was told to check                                                   | A setting nobody knows about                                                                       |
| `NoStopWithoutTick`       | A spend policy that stops every Worker is never sent without the tick naming the account                                                | Workers stop on an account the user didn't confirm                                                 |
| `TypeOK`                  | One write in flight at a time, only while the card is locked                                                                            | Two writes racing on one setting                                                                   |

Two configs: `model/Alerting.cfg` (notification policy: no versions, one action) and `model/Spend.cfg` (spend policy: `If-Match` versions, email or stop Workers).

## Run it

From the repo root, on every change to the covered code:

```sh
.agents/skills/verify-threshold-card-writes/check.sh          # about 15 s
.agents/skills/verify-threshold-card-writes/check.sh --trace  # with TLC's counterexample for each broken rule
```

It needs `mise` (it installs and pins TLC 1.7.4 and Temurin 25 on first run; set `TLA2TOOLS` and `JAVA` to use your own) and the repo's `npm install` (for `tsx`). It runs three parts and passes only when all agree:

1. **rules**: TLC checks each rule of each config separately (`.agents/formal/tlc-rules.sh`) and compares with `model/expected`, the rules known to break. `CHANGED` means a rule moved: a new bug, or a fixed one.
2. **mutants**: `model/mutants` breaks the model the way a code change would (drop the tick check, stop returning `made`, …). Each must make its rule fail (`caught`). `MISSED` means the rule can't fail and proves nothing. `STALE` means the mutant no longer matches the spec text: update it.
3. **code** (`conformance.ts`): checks that `form.ts` and `create.ts` do what each model step assumes, that the guards the model copies from the view and `forge-tools.ts` are still in the source verbatim, and replays each known finding on the real `form.ts`, `create.ts` and `fetchWithRetry` (against a local HTTP server that drops a connection after applying the write). `MISMATCH` means the code and the model disagree. `GONE` means a finding no longer reproduces.

Read every TLC result with the pstack `/statechart` skill: it turns a counterexample into the shortest path in plain words and, when rules hold, draws the card's flow.

## Telling a bug from a modeling error

- **A rule newly breaks (`CHANGED` to breaks):** read the trace with `--trace` or `/statechart`. Replay it step by step on the code: add it to `conformance.ts` as a replay using the `Card` and `FakeCloudflare` helpers there. If the code does it, it's a bug: report it, add the rule to `model/expected` only if the user accepts the finding for now. If the code can't do it, the model is wrong: fix the step that the code doesn't take, and add a conformance check for it.
- **`MISMATCH` in steps:** `form.ts` or `create.ts` changed what an answer does. If intended, change the matching action in `CardWrites.tla` (each is named after the step the check names), rerun, and read what moved.
- **`MISMATCH` in guards:** the line the model copies changed. Read the new code, change the matching action (the guard check names it), then update the quoted line in `conformance.ts`.
- **`GONE`:** a finding was fixed (good) or the replay no longer drives the code the way the model does. Confirm with the model: the rule should now hold in TLC too. Then remove it from `model/expected` and delete or invert its replay.
- Never weaken a rule to make it pass.

## What the model leaves out

- Only the server hand-off (`callServerTool`). The chat and request hand-offs (`sent`, `review`) write nothing themselves.
- Anything else that changes the setting (the dashboard, the model through `execute`, another card). Cloudflare changes only on the card's writes.
- Address edits and validation, the 500 ms double-click guard on Undo, focus, and copy other than the claims above.
- A write's effect and its answer are one step: the card is locked while a write is in flight, so nothing else the card can do lands between them.
- `refused` for Cloudflare's own reasons (a bad value, a missing scope) is any refusal that leaves Cloudflare unchanged. A 404 or a stale `If-Match` refusal happens exactly when the model's state says it must.
- Bounds: 2 creates, versions up to 3. The findings all appear within 7 steps.

## Known findings (at the sync commit)

1. **`OnMeansOn`**: Create → Undo; the DELETE goes through but the answer is lost; `callForgeTool` resends it (only POST and PATCH are exempt from `fetchWithRetry`'s network-error retry); Cloudflare answers 404; `create.ts` reads it as refused; the card shows "Didn't delete … still on" and tells the model it still exists. Same with Undo after "No answer" when the first delete had gone through.
2. **`RefusedMeansUnchanged` / `TryAgainCanWork`, spend policy**: Create → Edit → Save; the PUT goes through (version 1 → 2), the answer is lost, the Worker resends it with `If-Match: 1`; 412; the card says "Didn't save … wasn't changed. Try again", and every Try again is refused the same way. Also after "May have saved" → "Save anyway" when the first PUT went through.
3. **`DeletedMeansNothingLeft`**: Create gets no answer but went through → "Create anyway" → Undo → the card says "Deleted. Nothing will happen at the line" and tells the model "no alert from this card exists now" while the first one remains.
4. **`TryAgainCanWork`, any policy**: Create → Undo with no answer that went through → Edit → Save → 404 → "Didn't save … Try again", refused every time.

## Coverage record

| Model part                                | Code                                                                                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Phases`, the answer actions              | `src/threshold-alert/form.ts`: `Phase`, `afterCreate`, `afterSave`, `afterUndo`, `hintFor`                                                                                   |
| refused vs unknown                        | `src/threshold-alert/create.ts`: `write`, `writtenRef`                                                                                                                       |
| `*RetriedAfterItWentThrough`              | `src/tools/forge-tools.ts`: `callForgeTool` (`retryNetworkErrors`); `src/utils/fetch-retry.ts`: `fetchWithRetry`; `src/tools/api-call-result.ts`: `apiCallResult` first line |
| `Unlocked`, `Saving`, `CautionOk`, clicks | `src/workers-usage-alert/app/usage-alert-app.tsx`: `locked`, `saving`, `submit`, `onUndo`, `step`, the Undo/Edit buttons, the action `Radio.Group`, the caution `Checkbox`   |
| `Versioned`, `Accepts`                    | `src/threshold-alert/presets.ts`: `ALERTING_POLICY`, `SPEND_POLICY` (`ifMatch`), `WORKERS_SPEND.actions`                                                                     |

**Sync commit: `a3301dc0`.** The model was last confirmed to describe the files above at this commit (with the findings above). To see whether it needs another look:

```sh
git diff --stat a3301dc0 -- src/threshold-alert/form.ts src/threshold-alert/create.ts src/threshold-alert/presets.ts src/workers-usage-alert/app/usage-alert-app.tsx src/tools/forge-tools.ts src/utils/fetch-retry.ts src/tools/api-call-result.ts
```

Move the sync commit forward only after you have read those changes, confirmed that `CardWrites.tla` still describes them (or changed it), and `check.sh` passes.
