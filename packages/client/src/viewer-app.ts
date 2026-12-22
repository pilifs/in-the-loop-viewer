/**
 * Single lightweight SPA bootstrap imported by Base.astro.
 * Registers <proof-explorer> (hover/focus tooltips + drawer renderer) and boots the single
 * Navigation API router + post-first-paint parallel warmer (ViewerDocV1 + screens + fonts).
 * Press feedback starts first, so controls respond before anything else is ready.
 */
import './proof-explorer.ts';
import { initDisclosure } from './disclosure.ts';
import { initPress } from './press.ts';
import { viewerNav } from './viewer-nav.ts';

initPress();
initDisclosure();
viewerNav.init();
