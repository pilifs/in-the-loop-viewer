/// <reference types="astro/client" />
import type { CachePolicy } from './lib/cache.ts';

declare global {
  namespace App {
    interface Locals {
      tenant: string;
      /** Set by a page or endpoint; the middleware turns it into Cache-Control and Cache-Tag. */
      cache?: CachePolicy;
      tags?: string[];
    }
  }
}
export {};
