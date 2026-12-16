/** The Workers runtime's `WorkerEntrypoint`, as much of it as workers-oauth-provider needs in Node. */
export class WorkerEntrypoint<Env = unknown, Props = unknown> {
  constructor(
    readonly ctx: { props?: Props },
    readonly env: Env
  ) {}
}
