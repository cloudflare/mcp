---
name: verify-threshold-card-writes
description: "Model-check the threshold alert card's writes (Create, Save, Undo) against Cloudflare, with TLA+. Use when changing src/threshold-alert/form.ts, src/threshold-alert/create.ts, the write glue in src/workers-usage-alert/app/usage-alert-app.tsx (submit, onUndo, step, Edit), a preset's WriteTarget in presets.ts, or the retry rule in callForgeTool (src/tools/forge-tools.ts)."
---

# Verify the threshold card's writes

The card in `src/workers-usage-alert/app/usage-alert-app.tsx` creates a notification policy when the user clicks, then lets them Save a new threshold on it or Undo it. Every answer from Cloudflare can be done, refused, or lost, and a lost answer can mean the write went through. The card and the model are told what happened. This check explores **every order of clicks and answers** up to 2 created settings, and asks whether what the card shows is still true.

## The rules

Each is one INVARIANT in `model/CardWrites.tla`. The reader's sentence first, then the harm.

| Rule                      | The card promises                                                                                                                       | Harm when broken                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `OnMeansOn`               | "Alert on", or "Didn't delete … still on" (and the model's "it still exists"), means the setting exists                                 | The user and the model believe an alert protects them when it's gone                               |
| `DeletedMeansNothingLeft` | "Deleted. Nothing will happen at the line" (and the model's "no alert from this card exists now"), means nothing this card made is left | An alert keeps emailing after the card said none exists                                            |
| `TryAgainCanWork`         | After "Didn't save …", clicking Save again can succeed                                                                                            | The card is stuck: every Try again is refused, and Undo is unreachable from there                  |
| `NoSilentDuplicate`       | The card makes at most one setting unless the user clicked "Create anyway"                                                              | Two alerts from one card, without a warning                                                         |
| `NoUntoldOrphan`          | Every setting at Cloudflare is the one the card holds, or the model was told to check                                                   | A setting nobody knows about                                                                       |
| `GoneMeansGone`           | "Already deleted, so nothing was saved" leaves the card holding nothing, so its button creates                                          | Save and Undo aimed at a setting that no longer exists, refused forever                            |
| `TypeOK`                  | One write in flight at a time, only while the card is locked                                                                            | Two writes racing on one setting                                                                   |

One config: `model/Alerting.cfg` (a notification policy, written by id). The spend policy's `If-Match` versions, its 412 "Out of date" and the tick before stopping Workers were modelled until spend_policy was removed (R1-09b); `Spend.cfg`, `RefusedMeansUnchanged`, `NoStopWithoutTick` and `OutOfDateMeansChanged` are in git history for a card that brings them back. Without versions `RefusedMeansUnchanged` is always true, so it went too.

## Run it

From the repo root, on every change to the covered code:

```sh
.agents/skills/verify-threshold-card-writes/check.sh          # about 15 s
.agents/skills/verify-threshold-card-writes/check.sh --trace  # with TLC's counterexample for each broken rule
```

It needs `mise` (it installs and pins TLC 1.7.4 and Temurin 25 on first run; set `TLA2TOOLS` and `JAVA` to use your own) and the repo's `npm install` (for `tsx`). It runs three parts and passes only when all agree:

1. **rules**: TLC checks each rule of each config separately (`.agents/formal/tlc-rules.sh`) and compares with `model/expected`, the rules known to break. `CHANGED` means a rule moved: a new bug, or a fixed one.
2. **mutants**: `model/mutants` breaks the model the way a code change would (stop returning `made`, create while holding one, …). Each must make its rule fail (`caught`). `MISSED` means the rule can't fail and proves nothing. `STALE` means the mutant no longer matches the spec text: update it.
3. **code** (`conformance.ts`): checks that `form.ts` and `create.ts` do what each model step assumes, that the guards the model copies from the view and `forge-tools.ts` are still in the source verbatim, and replays each path that once broke a rule on the real `form.ts`, `create.ts` and `fetchWithRetry` (against a local HTTP server that drops a connection after applying the write). `MISMATCH` means the code and the model disagree. `BROKEN` means a fixed finding is back.

Read every TLC result with the pstack `/statechart` skill: it turns a counterexample into the shortest path in plain words and, when rules hold, draws the card's flow.

## Telling a bug from a modeling error

- **A rule newly breaks (`CHANGED` to breaks):** read the trace with `--trace` or `/statechart`. Replay it step by step on the code with the `Card` and `FakeCloudflare` helpers in `conformance.ts`. If the code does it, it's a bug: report it, and add the rule to `model/expected` only if the user accepts the finding for now. Once fixed, keep the replay as a `regression` that asserts the true claim. If the code can't do it, the model is wrong: fix the step that the code doesn't take, and add a conformance check for it.
- **`MISMATCH` in steps:** `form.ts` or `create.ts` changed what an answer does. If intended, change the matching action in `CardWrites.tla` (each is named after the step the check names), rerun, and read what moved.
- **`MISMATCH` in guards:** the line the model copies changed. Read the new code, change the matching action (the guard check names it), then update the quoted line in `conformance.ts`.
- **`BROKEN`:** a path that once broke a rule says something untrue again. Treat it as the finding it was (below); the matching TLC rule usually breaks too.
- Never weaken a rule to make it pass.

## What the model leaves out

- Only the server hand-off (`callServerTool`). The chat and request hand-offs (`sent`, `review`) write nothing themselves.
- Anything else that changes the setting (the dashboard, the model through `execute`, another card). Cloudflare changes only on the card's writes.
- Address edits and validation, the 500 ms double-click guard on Undo, focus, and copy other than the claims above.
- A write's effect and its answer are one step: the card is locked while a write is in flight, so nothing else the card can do lands between them.
- `callForgeTool` resends only GET and HEAD after a network error, so the card's own write never lands twice: a 404 means the setting is gone (`SaveGone`, `UndoGone`), because of an earlier write that got no answer.
- `refused` for Cloudflare's own reasons (a bad value, a missing scope) is any refusal that leaves Cloudflare unchanged. A 404 happens exactly when the model's state says it must.
- What a Save changes (the threshold) isn't modelled, only whether the setting exists.
- Bounds: 2 creates. The findings all appear within 7 steps.

## Fixed findings

All rules hold since these were fixed. Each path is a `regression` in `conformance.ts`, and a vitest test (`tests/threshold-alert-form.test.ts`) keeps it fixed in CI, which doesn't run TLC.

1. **`OnMeansOn`**: Create → Undo; the DELETE went through but the answer was lost; `callForgeTool` resent it; 404; the card said "Didn't delete … still on". Fixed: writes aren't resent, and a 404 on Undo reads as already deleted.
2. **`RefusedMeansUnchanged` / `TryAgainCanWork`, spend policy** (removed with spend_policy, R1-09b): Create → Edit → Save; the PUT went through, the answer was lost, the Worker resent it with the old `If-Match`; 412; "Didn't save … wasn't changed. Try again", refused every time. Fixed: the lost answer is "May have saved". Its replay now runs on a notification policy, where "Save anyway" saves.
3. **`DeletedMeansNothingLeft`**: Create got no answer but went through → "Create anyway" → Undo → "Deleted. Nothing will happen at the line" while the first one remained. Fixed: after an unanswered Create, Undo says another may exist (`maybeOthers`, `deletedMaybeMore`) and tells the model to check.
4. **`TryAgainCanWork`, any policy**: Create → Undo with no answer that went through → Edit → Save → 404 → "Didn't save … Try again", refused every time (the button now keeps its own name after a refusal, H4-02b). Fixed: a 404 on Save is "Already deleted", and the card forgets the setting, so the button creates.

## Coverage record

| Model part                                | Code                                                                                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Phases`, the answer actions, `Deleted`   | `src/threshold-alert/form.ts`: `Phase`, `afterCreate`, `afterSave`, `afterUndo`, `hintFor`, `buttonLabel`, `unansweredCreate`                                                |
| refused (with `httpStatus`) vs unknown    | `src/threshold-alert/create.ts`: `write`, `writtenRef`                                                                                                                       |
| `*Gone`, no resend                        | `src/tools/forge-tools.ts`: `callForgeTool` (`retryNetworkErrors`); `src/utils/fetch-retry.ts`: `fetchWithRetry`; `src/tools/api-call-result.ts`: `apiCallResult` first line |
| `Unlocked`, `Saving`, clicks              | `src/workers-usage-alert/app/usage-alert-app.tsx`: `locked`, `saving`, `submit`, `onUndo`, `step`, the Undo/Edit buttons                                                     |

**Sync commit: `bbc77264`.** The model was last confirmed to describe the files above at this commit. To see whether it needs another look:

```sh
git diff --stat bbc77264 -- src/threshold-alert/form.ts src/threshold-alert/create.ts src/threshold-alert/presets.ts src/workers-usage-alert/app/usage-alert-app.tsx src/tools/forge-tools.ts src/utils/fetch-retry.ts src/tools/api-call-result.ts
```

Move the sync commit forward only after you have read those changes, confirmed that `CardWrites.tla` still describes them (or changed it), and `check.sh` passes.
