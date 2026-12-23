/** Minimal `cloudflare:workers` stub for running Node Vitest tests. */
export const env: Record<string, unknown> = {}

export class WorkerEntrypoint<Env = unknown, Props = unknown> {
  constructor(
    readonly ctx: { props?: Props },
    readonly env: Env
  ) {}
}
