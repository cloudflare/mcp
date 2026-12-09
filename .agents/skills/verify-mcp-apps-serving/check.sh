#!/bin/sh
# Every mode × client × request cell of MCP Apps serving, on the real worker. From the repo root:
#   .agents/skills/verify-mcp-apps-serving/check.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../.."
npx --no-install vitest run --config "$here/vitest.config.ts"
