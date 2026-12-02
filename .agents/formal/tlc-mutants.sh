#!/bin/sh
# Show that each rule that holds can fail: apply each mutant in <model dir>/mutants
# to a copy of the spec and check that TLC finds the rule broken.
#
#   .agents/formal/tlc-mutants.sh <model dir>
#
# `mutants`: one per line, "<cfg name>|<rule>|<perl substitution on the spec>|<what it breaks in the code>".
set -eu
dir=$(cd "${1:?usage: tlc-mutants.sh <model dir>}" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
status=0
while IFS='|' read -r cfg rule subst what; do
  case "$cfg" in ''|'#'*) continue ;; esac
  m=$(mktemp -d)
  cp "$dir"/*.tla "$m"/
  spec=$(ls "$m"/*.tla | head -n 1)
  before=$(cksum <"$spec")
  perl -0pi -e "$subst" "$spec"
  if [ "$before" = "$(cksum <"$spec")" ]; then
    printf 'STALE    %-24s mutant no longer applies: %s\n' "$rule" "$what"; status=1; rm -rf "$m"; continue
  fi
  sed -n "/^INVARIANTS*/!p" "$dir/$cfg.cfg" >"$m/$cfg.cfg"
  printf 'INVARIANT %s\n' "$rule" >>"$m/$cfg.cfg"
  : >"$m/expected"
  if "$here/tlc-rules.sh" "$m" 2>/dev/null | grep -q "^$cfg  *$rule  *breaks"; then
    printf 'caught   %-24s %s\n' "$rule" "$what"
  else
    printf 'MISSED   %-24s %s\n' "$rule" "$what"; status=1
  fi
  rm -rf "$m"
done <"$dir/mutants"
exit $status
