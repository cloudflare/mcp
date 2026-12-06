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
    MaxCreates   \* bound on settings the card can create (policy ids 1..MaxCreates)

None == 0
Ids == 1..MaxCreates

Phases == {"editing", "deleted", "deletedMaybeMore", "gone", "sending", "created", "deleting",
           "undoRefused", "undoUnknown",
           "failedCreate", "failedCreateUnknown", "failedSave", "failedSaveUnknown"}

VARIABLES
    phase,      \* the view's Phase, flattened (form.ts `Phase`)
    write,      \* the write in flight: "none", "create", "save", "delete"
    madeId,     \* the view's `made`: the setting the card made, None for null
    cf,         \* cf[i]: whether Cloudflare holds policy i
    nextId,     \* the id Cloudflare gives the next create
    anyway,     \* the user clicked "Create anyway" after a create with no answer
    toldMaybe   \* the model was told a setting may exist and to check first

vars == <<phase, write, madeId, cf, nextId, anyway, toldMaybe>>

Exists(i) == i \in Ids /\ cf[i]
Live == {i \in Ids : Exists(i)}

Init ==
    /\ phase = "editing"
    /\ write = "none"
    /\ madeId = None
    /\ cf = [i \in Ids |-> FALSE]
    /\ nextId = 1
    /\ anyway = FALSE
    /\ toldMaybe = FALSE

\* `locked` in the view: the form takes clicks only while editing or failed.
Unlocked == phase \in {"editing", "deleted", "deletedMaybeMore", "gone", "failedCreate",
                       "failedCreateUnknown", "failedSave", "failedSaveUnknown"}
\* `saving` in the view: the card made a setting and isn't showing it on.
Saving == madeId # None

(* ---- Clicks ---- *)

\* The button, with no setting made: Create (or "Create anyway"; after a refusal, Create again).
YouClickCreate ==
    /\ Unlocked /\ ~Saving
    /\ phase' = "sending" /\ write' = "create"
    /\ anyway' = (anyway \/ phase = "failedCreateUnknown")
    /\ UNCHANGED <<madeId, cf, nextId, toldMaybe>>

\* The button, on the setting the card made: Save (or "Save anyway"; after a refusal, Save again).
YouClickSave ==
    /\ Unlocked /\ Saving
    /\ phase' = "sending" /\ write' = "save"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* Undo, shown on the done line while the card holds a setting.
YouClickUndo ==
    /\ phase \in {"created", "undoRefused", "undoUnknown"} /\ madeId # None
    /\ phase' = "deleting" /\ write' = "delete"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* Edit, on the done line (disabled while deleting).
YouClickEdit ==
    /\ phase \in {"created", "undoRefused", "undoUnknown"}
    /\ phase' = "editing"
    /\ UNCHANGED <<write, madeId, cf, nextId, anyway, toldMaybe>>

(* ---- Answers (create.ts `write`, classified done / refused / unknown) ---- *)

CreateDone ==
    /\ write = "create" /\ nextId <= MaxCreates
    /\ cf' = [cf EXCEPT ![nextId] = TRUE] /\ nextId' = nextId + 1
    /\ madeId' = nextId
    /\ phase' = "created" /\ write' = "none"
    /\ UNCHANGED <<anyway, toldMaybe>>

CreateRefused ==
    /\ write = "create"
    /\ phase' = "failedCreate" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* No answer (lost connection, timeout, 5xx), and the create was made.
CreateLostButMade ==
    /\ write = "create" /\ nextId <= MaxCreates
    /\ cf' = [cf EXCEPT ![nextId] = TRUE] /\ nextId' = nextId + 1
    /\ phase' = "failedCreateUnknown" /\ write' = "none" /\ toldMaybe' = TRUE
    /\ UNCHANGED <<madeId, anyway>>

CreateLost ==
    /\ write = "create"
    /\ phase' = "failedCreateUnknown" /\ write' = "none" /\ toldMaybe' = TRUE
    /\ UNCHANGED <<madeId, cf, nextId, anyway>>

SaveDone ==
    /\ write = "save" /\ Exists(madeId)
    /\ phase' = "created" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* Refused for Cloudflare's own reasons (a bad value, a missing scope): the policy is there.
\* A missing policy is SaveGone.
SaveRefused ==
    /\ write = "save" /\ Exists(madeId)
    /\ phase' = "failedSave" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* No answer, and the update was made: the policy holds the new threshold (not modelled).
SaveLostButMade ==
    /\ write = "save" /\ Exists(madeId)
    /\ phase' = "failedSaveUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

SaveLost ==
    /\ write = "save"
    /\ phase' = "failedSaveUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

\* 404: the policy is gone (an Undo with no answer that went through). afterSave forgets it,
\* so the button creates again. (callForgeTool doesn't resend a write after a network error,
\* so a 404 is never the answer to the card's own write landing twice.)
SaveGone ==
    /\ write = "save" /\ ~Exists(madeId)
    /\ madeId' = None
    /\ phase' = "gone" /\ write' = "none"
    /\ UNCHANGED <<cf, nextId, anyway, toldMaybe>>

\* afterUndo: with a Create that got no answer earlier (`unansweredCreate`, which is
\* toldMaybe here), "deleted" says another may exist.
Deleted == IF toldMaybe THEN "deletedMaybeMore" ELSE "deleted"

UndoDone ==
    /\ write = "delete" /\ Exists(madeId)
    /\ cf' = [cf EXCEPT ![madeId] = FALSE]
    /\ madeId' = None
    /\ phase' = Deleted /\ write' = "none"
    /\ UNCHANGED <<nextId, anyway, toldMaybe>>

\* 404: already gone (an earlier Undo with no answer that went through). afterUndo reads it as done.
UndoGone ==
    /\ write = "delete" /\ ~Exists(madeId)
    /\ madeId' = None
    /\ phase' = Deleted /\ write' = "none"
    /\ UNCHANGED <<cf, nextId, anyway, toldMaybe>>

\* Refused while the policy is there: Cloudflare's own reasons.
UndoRefused ==
    /\ write = "delete" /\ Exists(madeId)
    /\ phase' = "undoRefused" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

UndoLostButMade ==
    /\ write = "delete" /\ Exists(madeId)
    /\ cf' = [cf EXCEPT ![madeId] = FALSE]          \* afterUndo 'unknown' keeps `made`
    /\ phase' = "undoUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, nextId, anyway, toldMaybe>>

UndoLost ==
    /\ write = "delete"
    /\ phase' = "undoUnknown" /\ write' = "none"
    /\ UNCHANGED <<madeId, cf, nextId, anyway, toldMaybe>>

Next ==
    \/ YouClickCreate \/ YouClickSave \/ YouClickUndo \/ YouClickEdit
    \/ CreateDone \/ CreateRefused \/ CreateLostButMade \/ CreateLost
    \/ SaveDone \/ SaveRefused \/ SaveGone \/ SaveLostButMade \/ SaveLost
    \/ UndoDone \/ UndoGone \/ UndoRefused \/ UndoLostButMade \/ UndoLost

(* ---- Rules ---- *)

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

\* The button after a refused Save can work: the setting is still there.
TryAgainCanWork ==
    phase = "failedSave" => Exists(madeId)

\* The card makes at most one setting, unless the user clicked "Create anyway".
NoSilentDuplicate ==
    Cardinality(Live) > 1 => anyway

\* Every setting at Cloudflare is the one the card tracks, or the model was told to check.
NoUntoldOrphan ==
    \A i \in Live : i = madeId \/ toldMaybe

\* "Already deleted, so nothing was saved": the setting the card held is gone, and the
\* card no longer holds it.
GoneMeansGone ==
    phase = "gone" => madeId = None

=============================================================================
