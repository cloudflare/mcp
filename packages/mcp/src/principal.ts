import { createContext, createContextKey } from './context.js'
import type { Context } from './context.js'

const kPrincipal = createContextKey<string | undefined>(undefined, { description: 'principal' })

function normalizePrincipal(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Returns the trimmed, non-empty caller principal attached to `context`,
 * or `undefined` when absent or blank.
 */
export function principalOf(context: Context): string | undefined {
  return normalizePrincipal(context.get(kPrincipal))
}

/** Attaches an explicit caller `principal` to a fresh {@link Context}. */
export function withPrincipal(principal: string): Context
/** Attaches an explicit caller `principal` to an existing {@link Context} and returns it. */
export function withPrincipal(context: Context, principal: string): Context
export function withPrincipal(
  contextOrPrincipal: Context | string,
  maybePrincipal?: string
): Context {
  const context = typeof contextOrPrincipal === 'string' ? createContext() : contextOrPrincipal
  const raw = typeof contextOrPrincipal === 'string' ? contextOrPrincipal : maybePrincipal
  const normalized = normalizePrincipal(raw)
  return normalized === undefined ? context.delete(kPrincipal) : context.set(kPrincipal, normalized)
}
