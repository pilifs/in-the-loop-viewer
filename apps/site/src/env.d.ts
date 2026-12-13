/// <reference types="astro/client" />
import type { CachePolicy } from './lib/cache.ts';

export interface TimingSpan {
  name: string;
  dur: number;
  desc?: string;
}

declare global {
  namespace App {
    interface Locals {
      tenant: string;
      /** Set by a page or endpoint; the middleware turns it into Cache-Control and Cache-Tag. */
      cache?: CachePolicy;
      tags?: string[];
      /** Server-Timing spans accumulated during request handling. */
      timings?: TimingSpan[];
    }
  }
}
export {};
