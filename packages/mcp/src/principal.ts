import { createContext, createContextKey } from './context.js'
import type { Context } from './context.js'

export const kPrincipal = createContextKey<string | undefined>(undefined, {
  description: 'principal'
})

export function isPrincipal(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Returns the opaque, non-blank caller principal attached to `context`,
 * or `undefined` when absent or blank.
 */
export function principalOf(context: Context): string | undefined {
  return context.get(kPrincipal)
}

/** Attaches an explicit caller `principal` to a fresh {@link Context}. */
export function withPrincipal(principal: string): Context
/** Attaches an explicit caller `principal` to an existing {@link Context} and returns it. */
export function withPrincipal(context: Context, principal: string): Context
export function withPrincipal(...args: [string] | [Context, string]): Context {
  const [context, principal] = args.length === 1 ? [createContext(), args[0]] : args
  return isPrincipal(principal) ? context.set(kPrincipal, principal) : context.delete(kPrincipal)
}
