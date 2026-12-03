--------------------------- MODULE AppLifecycle ---------------------------
(***************************************************************************)
(* What an MCP App's view draws as the host's messages arrive, as          *)
(* mountMcpApp in src/mcp-apps/app-shell/mount.tsx handles them: connect,  *)
(* host context (theme, locale, toolInfo), tool input, the tool's result,  *)
(* a cancel, and the error view's Try again, which calls the tool again    *)
(* through the host (callServerTool) and draws what comes back.            *)
(*                                                                         *)
(* One step = one message or callback; each runs to completion in the      *)
(* iframe's single JavaScript thread.                                      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    HostSendsInput,  \* the host sends tool-input before the result (ext-apps: "sent after a tool call begins and before the tool result")
    MaxRetries,      \* bound on Try again clicks
    AppGatesRetry,   \* the App's renderError hides Try again on an error another try can't change
                     \* (D1: a missing database, a refused write; the threshold view: a refusal)
    RetryCancelled   \* mount's cancelled view offers Try again (MountOptions.retryCancelled, default true)

VARIABLES
    connected,   \* "connecting", "yes", "failed"
    toolKnown,   \* the host context has toolInfo (getHostContext().toolInfo)
    serverTools, \* getHostCapabilities().serverTools
    input,       \* `input`: "none" or "args" (the call's arguments as the host sent them)
    host,        \* the host's call: "running", "result", "error", "cancelled"
    drawn,       \* what `last` draws: "pending", "result", "error", "cancelled", "malformed", "disconnected"
    drawnFor,    \* `drawnFor`: whether the pending/error view was drawn knowing the tool
    retryShown,  \* the error view shows Try again (retryFor(toolName()) was defined at the last draw)
    retry,       \* a Try again call in flight: "none", or the arguments it sent: "args", "empty"
    retries,     \* Try again clicks so far
    retryArgs,   \* the arguments the last Try again sent (history)
    retryable    \* the error on screen is one another try could answer differently (the App's judgement)

vars == <<connected, toolKnown, serverTools, input, host, drawn, drawnFor, retryShown, retry, retries, retryArgs, retryable>>

\* What an error can be: without an App gate every error counts as retryable, as mount assumes.
Retryable == IF AppGatesRetry THEN BOOLEAN ELSE {TRUE}

\* `draw(node)`: records the tool the node was drawn for, and whether its error view offers Try again.
\* `tk`: whether toolName() is known at that draw; `in`: whether the call's arguments are.
\* (serverTools never changes.) retryFor needs all three: `name && input && serverTools`; the App's
\* renderError then shows it only for an error it judges retryable (`ok`, retryable after the step).
DrawGated(view, tk, in, ok) ==
    /\ drawn' = view
    /\ drawnFor' = tk
    /\ retryShown' = (((view = "error" /\ ok) \/ (view = "cancelled" /\ RetryCancelled)) /\ tk /\ in /\ serverTools)
DrawWith(view, tk, in) == DrawGated(view, tk, in, retryable) /\ UNCHANGED retryable
Draw(view, tk) == DrawWith(view, tk, input = "args")
\* A new answer: an error is retryable or not, anything else leaves nothing to retry.
DrawAnswer(view, tk) ==
    /\ \E ok \in IF view = "error" THEN Retryable ELSE {TRUE} :
         /\ retryable' = ok
         /\ DrawGated(view, tk, input = "args", ok)

Init ==
    /\ connected = "connecting" /\ toolKnown = FALSE /\ serverTools \in BOOLEAN
    /\ input = "none" /\ host = "running"
    /\ drawn = "pending" /\ drawnFor = FALSE /\ retryShown = FALSE   \* pending() before connect
    /\ retry = "none" /\ retries = 0 /\ retryArgs = "none" /\ retryable = TRUE

\* connect() resolves: followHost redraws `last` when the tool name changed.
Connected ==
    /\ connected = "connecting" /\ connected' = "yes"
    /\ \E tk \in BOOLEAN :     \* the host may or may not give toolInfo in ui/initialize
         /\ toolKnown' = tk
         /\ IF tk # drawnFor THEN Draw(drawn, tk) ELSE UNCHANGED <<drawn, drawnFor, retryShown, retryable>>
    /\ UNCHANGED <<serverTools, input, host, retry, retries, retryArgs>>

\* connect() rejects: disconnected, unless a result or error is already drawn (`answered`;
\* none can be here, since the host's messages need the connection).
ConnectFails ==
    /\ connected = "connecting" /\ connected' = "failed"
    /\ Draw("disconnected", toolKnown)
    /\ UNCHANGED <<toolKnown, serverTools, input, host, retry, retries, retryArgs>>

\* onhostcontextchanged: toolInfo arrives late; followHost redraws for the new tool name.
ToolInfoArrives ==
    /\ connected = "yes" /\ ~toolKnown /\ toolKnown' = TRUE
    /\ Draw(drawn, TRUE)
    /\ UNCHANGED <<connected, serverTools, input, host, retry, retries, retryArgs>>

\* ontoolinput: keeps the arguments. Settled (a result, error or cancel on screen), it redraws
\* `last`, so an error offers Try again now; otherwise pending() redraws with the input.
\* Under NoInput the host sends it only late, after its call ended.
Settled == drawn \in {"result", "malformed", "error", "cancelled"}
ToolInput ==
    /\ connected = "yes" /\ input = "none"
    /\ IF HostSendsInput THEN host = "running" ELSE host # "running"
    /\ input' = "args"
    /\ IF Settled THEN DrawWith(drawn, toolKnown, TRUE) ELSE DrawWith("pending", toolKnown, TRUE)
    /\ UNCHANGED <<connected, toolKnown, serverTools, host, retry, retries, retryArgs>>

\* ontoolresult: a result that matches the output schema, or one that doesn't, or a tool error.
\* ext-apps sends tool-input before the result, when it sends it.
ResultReady == connected = "yes" /\ host = "running" /\ (HostSendsInput => input = "args")
ToolResult ==
    /\ ResultReady /\ host' = "result"
    /\ \E view \in {"result", "malformed"} : Draw(view, toolKnown)
    /\ UNCHANGED <<connected, toolKnown, serverTools, input, retry, retries, retryArgs>>
ToolError ==
    /\ ResultReady /\ host' = "error"
    /\ DrawAnswer("error", toolKnown)
    /\ UNCHANGED <<connected, toolKnown, serverTools, input, retry, retries, retryArgs>>
ToolCancelled ==
    /\ connected = "yes" /\ host = "running" /\ host' = "cancelled"
    /\ Draw("cancelled", toolKnown)
    /\ UNCHANGED <<connected, toolKnown, serverTools, input, retry, retries, retryArgs>>

\* The error view's Try again: pending(), then callServerTool with `input ?? {}`.
YouClickTryAgain ==
    /\ drawn \in {"error", "cancelled"} /\ retryShown /\ retry = "none" /\ retries < MaxRetries
    /\ retry' = IF input = "args" THEN "args" ELSE "empty"
    /\ retryArgs' = retry'
    /\ retries' = retries + 1
    /\ Draw("pending", toolKnown)
    /\ UNCHANGED <<connected, toolKnown, serverTools, input, host>>

\* The retry's answer: show(result), or show({isError}) when callServerTool rejects.
RetryAnswers ==
    /\ retry # "none" /\ retry' = "none"
    /\ \E view \in {"result", "malformed", "error"} : DrawAnswer(view, toolKnown)
    /\ UNCHANGED <<connected, toolKnown, serverTools, input, host, retries, retryArgs>>

Done ==
    /\ (retry = "none" /\ host # "running") \/ connected = "failed"
    /\ UNCHANGED vars

Next ==
    \/ Connected \/ ConnectFails \/ ToolInfoArrives \/ ToolInput
    \/ ToolResult \/ ToolError \/ ToolCancelled
    \/ YouClickTryAgain \/ RetryAnswers \/ Done

(* ---- Rules ---- *)

\* Try again is offered only when it can run: the host calls server tools and named the tool.
TryAgainOnlyWhenItCanRun ==
    retryShown => (drawn \in {"error", "cancelled"} /\ serverTools /\ toolKnown)

\* Try again runs the tool with the call's own arguments, never with none.
TryAgainReplaysTheCall ==
    retryArgs # "empty"

\* The pending and error views are drawn for the tool the host named, once it named one
\* (a billing card's loading view shows billing copy).
ViewMatchesTool ==
    toolKnown => drawnFor

\* Once the host's call ended, the view shows its outcome or a retry's, never a pending view
\* nobody is waiting on.
NoPendingWithoutWork ==
    drawn = "pending" => (host = "running" \/ retry # "none")

\* An error view offers Try again whenever it can run: the host calls server tools, named the
\* tool and sent the call's arguments, whichever of those came last.
\* (With an App gate: whenever another try could also answer differently.)
TryAgainWhenItCan ==
    (serverTools /\ toolKnown /\ input = "args"
        /\ ((drawn = "error" /\ retryable) \/ (drawn = "cancelled" /\ RetryCancelled))) => retryShown

\* An error another try can't change (a missing database, a refused write, a missing permission)
\* offers no Try again: it would only show the same error again.
NoTryAgainThatCantHelp ==
    (retryShown /\ drawn = "error") => retryable

\* An App that turned the cancelled view's Try again off never shows it there.
NoTryAgainAfterCancelWhenOff ==
    (drawn = "cancelled" /\ ~RetryCancelled) => ~retryShown

=============================================================================
