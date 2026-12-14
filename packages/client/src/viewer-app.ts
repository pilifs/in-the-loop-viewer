/**
 * Single lightweight SPA bootstrap imported by Base.astro.
 * Registers <proof-explorer> (hover/focus tooltips + drawer renderer) and boots the single
 * Navigation API router + post-first-paint parallel warmer (ViewerDocV1 + screens + fonts).
 */
import './proof-explorer.ts';
import { viewerNav } from './viewer-nav.ts';

viewerNav.init();
