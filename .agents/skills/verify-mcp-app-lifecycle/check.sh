#!/bin/sh
# The whole check for the MCP App lifecycle (mount.tsx), from the repo root:
#   .agents/skills/verify-mcp-app-lifecycle/check.sh [--trace]
# 1. TLC on every rule of model/AppLifecycle.tla (Spec, NoInput and their Gated variants) against model/expected.
# 2. Mutants: each rule that holds is shown failing on a broken variant.
# 3. conformance.ts: the lines of mount.tsx the model copies, checked verbatim.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
cd "$root"
status=0
echo "== rules"; .agents/formal/tlc-rules.sh "$here/model" "${1:-}" || status=1
echo "== mutants"; .agents/formal/tlc-mutants.sh "$here/model" || status=1
echo "== code"; npx --no-install tsx "$here/conformance.ts" || status=1
[ $status = 0 ] && echo "PASS: model, mutants and source agree; known findings unchanged" || echo "FAIL: see CHANGED / MISSED / MISMATCH / GONE above"
exit $status
