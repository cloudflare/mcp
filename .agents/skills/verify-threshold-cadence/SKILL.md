---
name: verify-threshold-cadence
description: "Check the threshold alert's cadence on generated histories against independently stated rules: filled days, the rolling 7-day and month-to-date totals, the replay of past emails, and the typical period and suggested line. Use when changing src/threshold-alert/model.ts (measured, replayEmails, typicalPeriod, deriveModel), src/threshold-alert/history.ts (fillDays, historyWindows), or a preset's cadence."
---

# Verify the threshold cadence

The card draws a history and says what an alert at the line would have done: "3 past emails, first Mar 4", "Below a typical week", "Already over". Those sentences come from a small state machine per cadence in `src/threshold-alert/model.ts`. Rolling (the Workers monitor): an email when the 7-day total first reaches the line, then every 7 days while it stays over, starting again after a dip. Month (billing alerts, the spend policy): one email in each month whose total reaches the line. This check generates thousands of histories (seeded, no dependency) and compares the real functions with oracles that state each rule differently from the code.

## The rules

| Rule | Promise                                                                                                                                                                      | Harm when broken                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| C0   | `fillDays`: one entry per UTC day, from the first day with traffic to yesterday, each the sum of that day's rows, 0 where GraphQL returned none                              | Missing days shift every 7-day total (`measured` sums by position, not by date)       |
| C1   | `measured`: rolling, the sum of the 7 calendar days ending that day, from the 7th day on; month, the total since the 1st                                                     | The line is compared with the wrong number                                            |
| C2   | `replayEmails`, rolling: within each unbroken run of days at or over the line, an email on the run's first day and every 7th day after                                       | Wrong "past emails" count or first date                                               |
| C3   | `replayEmails`, month: one email per month that reaches the line, on the first day it does                                                                                   | The same, for billing alerts and spend policies                                       |
| C4   | `deriveModel`: by month the typical period is never above the busiest month; the suggested line is within the slider's range and, unless clamped to its top, above every bar | A card that opens with the alert already firing, or a "typical" taller than any month |

## Run it

```sh
npx --no-install tsx .agents/skills/verify-threshold-cadence/cadence.check.ts            # about 3 s
npx --no-install tsx .agents/skills/verify-threshold-cadence/cadence.check.ts --seed 7 --cases 20000
```

Run it on every change to the covered code. A failure prints the rule, the day and both values. Rerun with the same `--seed` to reproduce it. The last line is informational (see A1) and never fails the run.

## A bug or a checking error

- Take the failing case's seed and add a `console.log` of `days` for that case. Check the day by hand against the rule's sentence above. If the code is wrong, it's a bug. If the oracle is wrong, fix the oracle and say which sentence it misread.
- If the rule itself changed on purpose (say, a new cadence, or rolling emails that follow Cloudflare's cooldown, A1), change the oracle and this table in the same change.
- The generator makes 60 to 120 days of traffic before the 89-day window's end, with gaps, split rows, weekend dips, bursts and idle stretches. If a failure needs an input the reader can't return, say why before narrowing the generator.

## Assumptions and open questions (not verified here)

- **A1, Cloudflare's `alert_interval`:** the monitor policy sets `alert_interval: '168h'`, and the replay starts a new 7-day cycle after any dip under the line. If Cloudflare treats `alert_interval` as a cooldown that a dip doesn't reset, the real alert emails less often. On generated histories the email count would differ on about half of all series (1,497 of 3,000 at the default seed). Settle it against Cloudflare's notification docs or a live test before trusting "N past emails" on the Workers monitor.
- **Spend policies email at 80% and at 100%** (`WORKERS_SPEND` `does`); the replay counts only the line (100%).
- **A spend limit that stops Workers** is replayed as emails too. The card's legend then says "N past emails" where, at the line, Workers would have stopped.
- Days are UTC calendar days. The monitor runs hourly over a 168-hour window, so its real first email can come hours before the day the replay names.
- A spend policy's billing period can start on another day than the 1st. The limitations the tool returns say so.

## Coverage record

| Rule     | Code                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------- |
| C0       | `fillDays`, `historyWindows` in `src/threshold-alert/history.ts`                                                    |
| C1       | `measured` in `src/threshold-alert/model.ts`                                                                        |
| C2, C3   | `replayEmails` in `model.ts` (used by `outcome` and `tipBody` in `src/workers-usage-alert/app/usage-alert-app.tsx`) |
| C4       | `deriveModel`, `typicalPeriod`, `SUGGESTED_OVER_BUSIEST` in `model.ts`                                              |
| cadences | `ROLLING_7_DAYS`, `CALENDAR_MONTH`; each preset's `cadence` in `src/threshold-alert/presets.ts`                     |

**Sync commit: `a3301dc0`.** Check for drift with:

```sh
git diff --stat a3301dc0 -- src/threshold-alert/model.ts src/threshold-alert/history.ts src/threshold-alert/presets.ts
```

Move the sync commit forward only after you've read those changes, confirmed that the oracles still state the rules, and the check passes on several seeds.
