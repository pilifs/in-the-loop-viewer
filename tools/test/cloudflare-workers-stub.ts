/** Test stand-in for the Workers runtime module. */
export const env: Record<string, unknown> = { ENVIRONMENT: 'test', DEFAULT_TENANT: 'in-the-loop' };
export class DurableObject {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, e: unknown) {
    this.ctx = ctx;
    this.env = e;
  }
}
export class WorkflowEntrypoint {}
