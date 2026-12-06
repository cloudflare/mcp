#!/bin/sh
# Check every rule (INVARIANT) of every config in a TLA+ model folder, one TLC
# run per rule, so one broken rule doesn't hide the others. Compares the
# result with the folder's `expected` file and exits non-zero on any change.
#
#   .agents/formal/tlc-rules.sh <model dir> [--trace]
#
# <model dir> holds one SPEC.tla, one or more *.cfg, and `expected`: one line
# per rule that is known to break, "<cfg name> <rule>". Every other rule must
# hold. --trace prints TLC's counterexample for each rule that breaks.
#
# TLC is pinned with mise: tla2tools 1.7.4 on Temurin 25. Set TLA2TOOLS (the
# jar) and JAVA to use another install.
set -eu

dir=${1:?usage: tlc-rules.sh <model dir> [--trace]}
trace=${2:-}
dir=$(cd "$dir" && pwd)
spec=$(ls "$dir"/*.tla | grep -v '/MC' | head -n 1)
module=$(basename "$spec" .tla)

TLC_TOOL='http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4'
JAVA_TOOL='java@temurin-25'
if [ -z "${TLA2TOOLS:-}" ]; then
  mise install --quiet "$JAVA_TOOL" "$TLC_TOOL" >/dev/null 2>&1 || true
  TLA2TOOLS="$(mise where "$TLC_TOOL")/tla2tools.jar"
  JAVA=${JAVA:-$(mise which java --tool "$JAVA_TOOL")}
fi
JAVA=${JAVA:-java}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$dir"/*.tla "$work"/

expected="$dir/expected"
[ -f "$expected" ] || : >"$expected"
status=0
for cfg in "$dir"/*.cfg; do
  name=$(basename "$cfg" .cfg)
  rules=$(sed -n 's/^INVARIANTS*[[:space:]]*//p' "$cfg")
  for rule in $rules; do
    sed '/^INVARIANTS*/d' "$cfg" >"$work/MC.cfg"
    printf 'INVARIANT %s\n' "$rule" >>"$work/MC.cfg"
    out="$work/$name-$rule.out"
    (cd "$work" && "$JAVA" -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC \
      -config MC.cfg -workers 1 -metadir "$work/states" "$module.tla" >"$out" 2>&1) || true
    if grep -q "Invariant $rule is violated" "$out"; then
      got=breaks
    elif grep -q "Model checking completed. No error has been found" "$out"; then
      got=holds
    else
      got=error
    fi
    states=$(sed -n 's/.* \([0-9][0-9,]*\) distinct states found.*/\1/p' "$out" | tail -n 1)
    if grep -qx "$name $rule" "$expected"; then want=breaks; else want=holds; fi
    mark=ok
    [ "$got" = "$want" ] || { mark=CHANGED; status=1; }
    printf '%-10s %-24s %-7s (expected %s, %s states) %s\n' "$name" "$rule" "$got" "$want" "${states:-?}" "$mark"
    if [ "$got" = error ] || { [ "$got" = breaks ] && { [ "$mark" = CHANGED ] || [ "$trace" = --trace ]; }; }; then
      sed -n '/Error:/,/^Finished/p' "$out" | sed 's/^/    /'
    fi
  done
done
exit $status
