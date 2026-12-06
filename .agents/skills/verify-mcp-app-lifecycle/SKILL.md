---
name: verify-mcp-app-lifecycle
description: "Model-check what an MCP App's view draws as host messages arrive (connect, host context and toolInfo, tool input, result, error, cancel, Try again), with TLA+. Use when changing src/mcp-apps/app-shell/mount.tsx, or how a view's renderPending/renderError use the tool name and retry (src/workers-usage-alert/app/usage-alert-app.tsx, bottom)."
---

# Verify the MCP App lifecycle

`mountMcpApp` (`src/mcp-apps/app-shell/mount.tsx`) connects to the host and draws one thing at a time: pending, a result, a malformed result, a tool error with Try again, cancelled, or disconnected. The host's messages can come in many orders: `toolInfo` before or after connecting, input before the result, a late context change. Try again calls the tool again through the host and draws its answer. This check explores **every order** of those messages, with up to 2 Try again clicks.

## The rules

INVARIANTs in `model/AppLifecycle.tla`:

| Rule                       | The view promises                                                              | Harm when broken                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `TryAgainOnlyWhenItCanRun` | Try again appears only when the host calls server tools and has named the tool | A button that does nothing, or calls no tool                                                            |
| `TryAgainWhenItCan`        | An error, or a cancelled call, offers Try again as soon as the tool name, input and server tools are all known, in any order | An outage the user could retry shows no way to retry                                          |
| `TryAgainReplaysTheCall`   | Try again runs the tool with the call's own arguments                          | The retry reads another account (the session's default) or a different limit, and the card writes to it |
| `ViewMatchesTool`          | Once the host names the tool, the pending and error views are drawn for it     | An R2 card loading with the requests alert's copy                                                       |
| `NoPendingWithoutWork`     | A pending view shows only while the host's call or a retry is running          | A card stuck on "Reading usage…" forever                                                                |
| `NoTryAgainThatCantHelp`   | On an error, Try again appears only when another try can change it (not a refusal) | A button that gives the same refusal again, and a user who keeps pressing it                        |
| `NoTryAgainAfterCancelWhenOff` | An App that set `retryCancelled: false` never shows Try again on its cancelled view | A call the App shouldn't start again from the card, started again                                  |

Configs: `model/Spec.cfg` assumes what the ext-apps docs say (`ontoolinput`: "sent after a tool call begins and before the tool result is available"). `model/NoInput.cfg` drops that assumption, for a host that sends the result without the input. Both leave `AppGatesRetry` off: every error is retryable, mount's own assumption. `model/Gated.cfg` and `model/NoInput-Gated.cfg` are the same with `AppGatesRetry` on, for an App whose `renderError` hides Try again on an error another try can't change (the threshold view on a refusal, D1 on a missing database or a refused write): each new error is then retryable or not (`retryable`), and `retryShown` needs it. `RetryCancelled` is mount's `retryCancelled` (default true: the cancelled view offers Try again too); every config above sets it, and `model/NoCancelRetry.cfg` is Spec with it off. The state hunt (`conform.mjs`) checks D1 and usage walks against `Gated.cfg`.

## Run it

From the repo root:

```sh
.agents/skills/verify-mcp-app-lifecycle/check.sh          # about 10 s
.agents/skills/verify-mcp-app-lifecycle/check.sh --trace  # with each counterexample
```

It needs `mise` (TLC 1.7.4 and Temurin 25 are pinned and installed on first use; `TLA2TOOLS` and `JAVA` override them) and the repo's `npm install`. Three parts:

1. **rules**: `.agents/formal/tlc-rules.sh` runs TLC on each rule of each config and compares with `model/expected`. `CHANGED` means a rule moved.
2. **mutants**: `.agents/formal/tlc-mutants.sh` applies each line of `model/mutants`, a model version of a `mount.tsx` change (drop the `serverTools` check, drop the retry's `.catch`, …), and its rule must fail (`caught`). `MISSED` means the rule can't fail. `STALE` means the mutant no longer matches the spec text.
3. **code** (`conformance.ts`): `mount.tsx` can't run under Node without a DOM library, which the repo doesn't have (adding one, such as happy-dom, is a new dependency: ask first). So each line the model copies is checked verbatim in the source. `MISMATCH` names the model action to re-read.

Read every TLC result with the pstack `/statechart` skill: it gives a counterexample as the shortest path in plain words, and charts the lifecycle when the rules hold.

## A bug or a modeling error

- **`MISMATCH`:** a copied line changed. Read the new `mount.tsx`, change the action the check names (`Draw`, `Connected`, `YouClickTryAgain`, …) so it does what the code now does, rerun, then update the quoted line.
- **A rule newly breaks:** take the trace with `--trace`. Every step is a callback in `mount.tsx`. Walk it in a real host if you can (the MCP Apps playground, or Claude with the dev server). If the code can't take a step (for example, a message the host never sends in that order), the model is too loose: tighten the action and say which ext-apps rule justifies it.
- Never weaken a rule to make it pass.

## What the model leaves out

- Theme and locale changes, except that they redraw `last` (`relocalised`). Locale formatting isn't checked.
- What the card does inside a result (its writes are `verify-threshold-card-writes`).
- Streaming `ontoolinputpartial`, which mount ignores.
- A host that sends several results to one view: the model has one host call.
- Try again's call never settling (a liveness question; the model has the answer arrive).
- Each callback runs to completion: the iframe has one thread.

## Findings (at the sync commit)

Every rule holds under all five configs, and each of the 12 mutants is caught (N2-01 added the App's retry gate; qa-found's RetryCancelled update, for foundation 4142a3ec, added Try again after a cancel). The default views are now `ShortState`, drawn by mount's `state()` (H1-13, H2-07, 4142a3ec); the lifecycle is unchanged otherwise. The hardening the first run suggested is in `mount.tsx`: Try again needs the call's input (`name && input && serverTools`), and a late `ontoolinput` redraws a settled error so Try again appears then. A late cancel or a failed connect no longer replaces a result already drawn (`answered`).

## Coverage record

| Model part                                              | Code (`src/mcp-apps/app-shell/mount.tsx` unless noted)                                                                        |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Draw`, `drawnFor`                                      | `draw`, `last`, `drawnFor`                                                                                                    |
| `Connected`, `ConnectFails`, `ToolInfoArrives`          | `app.connect().then(…, …)`, `onhostcontextchanged`, `followHost`                                                              |
| `ToolInput`, `ToolResult`, `ToolError`, `ToolCancelled` | `ontoolinput` (`settled`), `ontoolresult` → `show`, `ontoolcancelled` (`answered`)                                            |
| `retryShown`, `YouClickTryAgain`, `RetryAnswers`        | `retryFor` in `show`; `renderPending`, `renderError` and `pending.retry` in `src/workers-usage-alert/app/usage-alert-app.tsx` |
| `AppGatesRetry`, `retryable`                            | `renderError` in `src/workers-usage-alert/app/usage-alert-app.tsx`: Try again only when `pending.retry && !pending.failure.refused` |

**Sync commit: `1b7efe6d`.** Check for drift with:

```sh
git diff --stat 1b7efe6d -- src/mcp-apps/app-shell/mount.tsx src/workers-usage-alert/app/usage-alert-app.tsx
```

Move the sync commit forward only after you've read those changes, confirmed that the model still describes them (or changed it), and `check.sh` passes.
