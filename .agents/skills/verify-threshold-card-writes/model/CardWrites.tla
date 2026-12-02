---------------------------- MODULE CardWrites ----------------------------
(***************************************************************************)
(* The threshold card's writes: Create, Save and Undo, as the view in      *)
(* src/workers-usage-alert/app/usage-alert-app.tsx sends them and          *)
(* src/threshold-alert/form.ts (afterCreate, afterSave, afterUndo) settles  *)
(* them, against the setting as Cloudflare holds it.                        *)
(*                                                                         *)
(* One step = one click, or one write's answer. While a write is in flight *)
(* the card is locked (`locked` in the view: phase is sending, or created   *)
(* with undo 'deleting', where Edit is disabled), so a write's effect at   *)
(* Cloudflare and its answer are one step here.                            *)
(*                                                                         *)
(* Server hand-off (callServerTool) only: the chat and request hand-offs   *)
(* write nothing.                                                          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Versioned,   \* TRUE: a spend policy (If-Match on update and delete). FALSE: a notification policy.
    Stops,       \* TRUE: the preset has the usage_block action, whose caution needs the tick.
    MaxCreates,  \* bound on settings the card can create (policy ids 1..MaxCreates)
    MaxVersion   \* bound on a spend policy's version

None == 0
Ids == 1..MaxCreates
Gone == 0                       \* cf[i] = Gone: no such setting at Cloudflare

Phases == {"editing", "deleted", "deletedMaybeMore", "gone", "sending", "created", "deleting",
           "undoRefused", "undoUnknown",
           "failedCreate", "failedCreateUnknown", "failedSave", "failedSaveUnknown",
           "failedSaveConflict"}

VARIABLES
    phase,      \* the view's Phase, flattened (form.ts `Phase`)
    write,      \* the write in flight: "none", "create", "save", "delete"
    madeId,     \* the view's `made`: the setting the card made, None for null
    madeVer,    \* `made.version`, the If-Match the next update or delete sends
    cf,         \* cf[i]: Gone, or the version Cloudflare holds for policy i
    nextId,     \* the id Cloudflare gives the next create
    action,     \* "email" or "stop" (WORKERS_SPEND's notification / usage_block)
    ticked,     \* the view's `confirmed`: the caution's tick
    anyway,     \* the user clicked "Create anyway" after a create with no answer
    toldMaybe,  \* the model was told a setting may exist and to check first
    untickedStop \* a stop write was sent without the tick (history)

vars == <<phase, write, madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

Exists(i) == i \in Ids /\ cf[i] # Gone
Live == {i \in Ids : Exists(i)}

Init ==
    /\ phase = "editing"
    /\ write = "none"
    /\ madeId = None /\ madeVer = 0
    /\ cf = [i \in Ids |-> Gone]
    /\ nextId = 1
    /\ action \in (IF Stops THEN {"email", "stop"} ELSE {"email"})
    /\ ticked = FALSE
    /\ anyway = FALSE
    /\ toldMaybe = FALSE
    /\ untickedStop = FALSE

\* `locked` in the view: the form takes clicks only while editing or failed, and not
\* on a Save refused as out of date (`conflict`), which sending again can't fix.
Unlocked == phase \in {"editing", "deleted", "deletedMaybeMore", "gone", "failedCreate",
                       "failedCreateUnknown", "failedSave", "failedSaveUnknown"}
\* `submit`'s caution check: a stop setting needs the tick before anything is sent.
CautionOk == action = "stop" => ticked
\* `saving` in the view: the card made a setting and isn't showing it on.
Saving == madeId # None

(* ---- Clicks ---- *)

\* The button, with no setting made: Create (or "Create anyway", or "Try again").
YouClickCreate ==
    /\ Unlocked /\ ~Saving /\ CautionOk
    /\ phase' = "sending" /\ write' = "create"
    /\ anyway' = (anyway \/ phase = "failedCreateUnknown")
    /\ untickedStop' = (untickedStop \/ (action = "stop" /\ ~ticked))
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, toldMaybe>>

\* The button, on the setting the card made: Save (or "Save anyway", "Try again").
YouClickSave ==
    /\ Unlocked /\ Saving /\ CautionOk
    /\ phase' = "sending" /\ write' = "save"
    /\ untickedStop' = (untickedStop \/ (action = "stop" /\ ~ticked))
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe>>

\* Undo, shown on the done line while the card holds a setting.
YouClickUndo ==
    /\ phase \in {"created", "undoRefused", "undoUnknown"} /\ madeId # None
    /\ phase' = "deleting" /\ write' = "delete"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* Edit, on the done line (disabled while deleting).
YouClickEdit ==
    /\ phase \in {"created", "undoRefused", "undoUnknown"}
    /\ phase' = "editing"
    /\ UNCHANGED <<write, madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* The caution's checkbox is drawn only for the stop action (`ready && caution`).
YouTick ==
    /\ Stops /\ Unlocked /\ action = "stop"
    /\ ticked' = ~ticked
    /\ UNCHANGED <<phase, write, madeId, madeVer, cf, nextId, action, anyway, toldMaybe, untickedStop>>

\* The "At the line" choice: resets the tick; a refused write's message clears.
YouSwitchAction ==
    /\ Stops /\ Unlocked
    /\ action' = IF action = "stop" THEN "email" ELSE "stop"
    /\ ticked' = FALSE
    /\ phase' = IF phase \in {"failedCreate", "failedSave"} THEN "editing" ELSE phase
    /\ UNCHANGED <<write, madeId, madeVer, cf, nextId, anyway, toldMaybe, untickedStop>>

(* ---- Answers (create.ts `write`, classified done / refused / unknown) ---- *)

\* Cloudflare would accept an update or delete of policy i at version v.
Accepts(i, v) == Exists(i) /\ (~Versioned \/ cf[i] = v)
Bump(i) == IF Versioned THEN cf[i] + 1 ELSE 1

CreateDone ==
    /\ write = "create" /\ nextId <= MaxCreates
    /\ cf' = [cf EXCEPT ![nextId] = 1] /\ nextId' = nextId + 1
    /\ madeId' = nextId /\ madeVer' = 1
    /\ phase' = "created" /\ write' = "none"
    /\ UNCHANGED <<action, ticked, anyway, toldMaybe, untickedStop>>

CreateRefused ==
    /\ write = "create"
    /\ phase' = "failedCreate" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* No answer (lost connection, timeout, 5xx), and the create was made.
CreateLostButMade ==
    /\ write = "create" /\ nextId <= MaxCreates
    /\ cf' = [cf EXCEPT ![nextId] = 1] /\ nextId' = nextId + 1
    /\ phase' = "failedCreateUnknown" /\ write' = "none" /\ toldMaybe' = TRUE
    /\ UNCHANGED <<madeId, madeVer, action, ticked, anyway, untickedStop>>

CreateLost ==
    /\ write = "create"
    /\ phase' = "failedCreateUnknown" /\ write' = "none" /\ toldMaybe' = TRUE
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, untickedStop>>

SaveDone ==
    /\ write = "save" /\ Accepts(madeId, madeVer)
    /\ cf' = [cf EXCEPT ![madeId] = Bump(madeId)]
    /\ madeVer' = Bump(madeId)              \* afterSave keeps result.ref.version
    /\ phase' = "created" /\ write' = "none"
    /\ UNCHANGED <<madeId, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* Refused for Cloudflare's own reasons (a bad value, a missing scope): the policy is there,
\* at the version the card sends. A missing policy or a stale If-Match is SaveGone or SaveConflict.
SaveRefused ==
    /\ write = "save" /\ Accepts(madeId, madeVer)
    /\ phase' = "failedSave" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

SaveLostButMade ==
    /\ write = "save" /\ Accepts(madeId, madeVer)
    /\ cf' = [cf EXCEPT ![madeId] = Bump(madeId)]   \* afterSave 'unknown' keeps `made` as it was
    /\ phase' = "failedSaveUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

SaveLost ==
    /\ write = "save"
    /\ phase' = "failedSaveUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* 404: the policy is gone (an Undo with no answer that went through). afterSave forgets it,
\* so the button creates again. (callForgeTool doesn't resend a write after a network error,
\* so a 404 or 412 is never the answer to the card's own write landing twice.)
SaveGone ==
    /\ write = "save" /\ ~Exists(madeId)
    /\ madeId' = None /\ madeVer' = 0
    /\ phase' = "gone" /\ write' = "none"
    /\ UNCHANGED <<cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* 412: the spend policy's version isn't the one the card sends (a Save with no answer that
\* went through). afterSave says it's out of date; the form locks.
SaveConflict ==
    /\ write = "save" /\ Versioned /\ Exists(madeId) /\ cf[madeId] # madeVer
    /\ phase' = "failedSaveConflict" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* afterUndo: with a Create that got no answer earlier (`unansweredCreate`, which is
\* toldMaybe here), "deleted" says another may exist.
Deleted == IF toldMaybe THEN "deletedMaybeMore" ELSE "deleted"

UndoDone ==
    /\ write = "delete" /\ Accepts(madeId, madeVer)
    /\ cf' = [cf EXCEPT ![madeId] = Gone]
    /\ madeId' = None /\ madeVer' = 0
    /\ phase' = Deleted /\ write' = "none"
    /\ UNCHANGED <<nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* 404: already gone (an earlier Undo with no answer that went through). afterUndo reads it as done.
UndoGone ==
    /\ write = "delete" /\ ~Exists(madeId)
    /\ madeId' = None /\ madeVer' = 0
    /\ phase' = Deleted /\ write' = "none"
    /\ UNCHANGED <<cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

\* Refused while the policy is there: Cloudflare's own reasons, or a stale If-Match.
UndoRefused ==
    /\ write = "delete" /\ Exists(madeId)
    /\ phase' = "undoRefused" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

UndoLostButMade ==
    /\ write = "delete" /\ Accepts(madeId, madeVer)
    /\ cf' = [cf EXCEPT ![madeId] = Gone]           \* afterUndo 'unknown' keeps `made`
    /\ phase' = "undoUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, nextId, action, ticked, anyway, toldMaybe, untickedStop>>

UndoLost ==
    /\ write = "delete"
    /\ phase' = "undoUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, madeVer, cf, nextId, action, ticked, anyway, toldMaybe, untickedStop>>


\* Out of date is where the card stops: the form is locked and says to ask in chat. Its
\* only step is staying there, so TLC doesn't read it as a deadlock.
StaysOutOfDate ==
    /\ phase = "failedSaveConflict"
    /\ UNCHANGED vars

Next ==
    \/ StaysOutOfDate
    \/ YouClickCreate \/ YouClickSave \/ YouClickUndo \/ YouClickEdit
    \/ YouTick \/ YouSwitchAction
    \/ CreateDone \/ CreateRefused \/ CreateLostButMade \/ CreateLost
    \/ SaveDone \/ SaveRefused \/ SaveGone \/ SaveConflict \/ SaveLostButMade \/ SaveLost
    \/ UndoDone \/ UndoGone \/ UndoRefused \/ UndoLostButMade \/ UndoLost

Bounded == \A i \in Ids : cf[i] <= MaxVersion

(* ---- Rules ---- *)

\* The form's own rule (form.ts header): a write that may have been made is never reported
\* as not made. "Didn't save ... wasn't changed" after a Save means Cloudflare holds the
\* version the card last saved, unchanged by that click.
RefusedMeansUnchanged ==
    phase = "failedSave" /\ Exists(madeId) => (~Versioned \/ cf[madeId] = madeVer)

TypeOK ==
    /\ phase \in Phases
    /\ write \in {"none", "create", "save", "delete"}
    /\ (write # "none") <=> (phase \in {"sending", "deleting"})

\* "Alert on" / "Didn't delete: ... still on", and what the model is told then, are true:
\* the card's setting exists at Cloudflare.
OnMeansOn ==
    phase \in {"created", "undoRefused"} => Exists(madeId)

\* "Deleted. Nothing will happen at the line" (and the model's "no alert from this card
\* exists now"): no setting this card made is left at Cloudflare.
DeletedMeansNothingLeft ==
    phase = "deleted" => Live = {}

\* "Try again" after a refused Save can work: the setting is still there, at the
\* version the card would send as If-Match.
TryAgainCanWork ==
    phase = "failedSave" => Accepts(madeId, madeVer)

\* The card makes at most one setting, unless the user clicked "Create anyway".
NoSilentDuplicate ==
    Cardinality(Live) > 1 => anyway

\* Every setting at Cloudflare is the one the card tracks, or the model was told to check.
NoUntoldOrphan ==
    \A i \in Live : i = madeId \/ toldMaybe

\* A setting that stops every Worker is never sent without the tick naming the account.
NoStopWithoutTick == ~untickedStop

\* "Out of date: the spending limit changed since this card last saved it" is true: it's
\* there, at a version other than the one the card holds.
OutOfDateMeansChanged ==
    phase = "failedSaveConflict" => Exists(madeId) /\ cf[madeId] # madeVer

\* "Already deleted, so nothing was saved": the setting the card held is gone, and the
\* card no longer holds it.
GoneMeansGone ==
    phase = "gone" => madeId = None

=============================================================================
