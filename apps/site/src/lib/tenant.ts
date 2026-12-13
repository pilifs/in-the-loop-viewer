/**
 * Tenant resolution: one middleware resolves the tenant from the hostname, or from a path prefix on
 * the shared host (/<factory>/…) once there is more than one. Today every hostname maps to
 * in-the-loop, but nothing below this assumes there is only one tenant.
 */
import { env } from 'cloudflare:workers';

const HOSTS: Record<string, string> = {
  'loop.terminalvalue.net': 'in-the-loop',
  'viewer-site-dev.filips-4a1.workers.dev': 'in-the-loop',
};

export function resolveTenant(url: URL): string {
  return HOSTS[url.hostname] ?? (env as unknown as { DEFAULT_TENANT?: string }).DEFAULT_TENANT ?? 'in-the-loop';
}
