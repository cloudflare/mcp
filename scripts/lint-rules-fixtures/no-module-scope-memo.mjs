// Each line marked `expect:` must be reported by that rule, and no other line may be.
let cache
let pending = null
export let shared = undefined
let counter = 0
let ready

ready = true

export function load() {
  cache = 1 // expect: no-module-scope-memo
  shared = 2 // expect: no-module-scope-memo
  counter = counter + 1
  let local
  local = 3
  return local
}

{
  pending ??= 4 // expect: no-module-scope-memo
}
