/**
 * Bundled screen registry loaded in parallel with ViewerDocV1 after first paint.
 * Importing this single chunk registers all interactive light-DOM elements used across screens
 * and exposes the synchronous renderScreen() dispatcher with zero subsequent module imports.
 */
import '../brief-search.ts';
import '../filter-panel.ts';
import '../copy-button.ts';
import '../live-fragment.ts';
import '../agent-log.ts';
import '../live-workspace.ts';

import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { renderHomeScreen } from './home.ts';
import { renderIssuesScreen, renderProofsAllScreen, renderProofsProjectsScreen } from './proofs.ts';
import { renderChangeStoryScreen, renderIssueDetailScreen } from './detail.ts';
import { renderFactoryScreen } from './factory.ts';
import { renderAboutScreen, renderTrendsScreen } from './trends-about.ts';
import { renderBriefScreen, renderQueueScreen } from './queue-brief.ts';
import { renderPortfolioScreen } from './portfolio.ts';
import { renderLiveScreen } from './live.ts';
import type { ScreenRenderContext, ScreenResult } from './types.ts';

export function renderScreen(route: ViewerRoute, idx: ViewerIndex, ctx: ScreenRenderContext): ScreenResult | null {
  switch (route.kind) {
    case 'home':
      return renderHomeScreen(route, idx);
    case 'proofs':
      return renderProofsAllScreen(route, idx);
    case 'projects':
      return renderProofsProjectsScreen(route, idx);
    case 'issues':
      return renderIssuesScreen(route, idx);
    case 'change':
      return renderChangeStoryScreen(route, idx);
    case 'issue':
      return renderIssueDetailScreen(route, idx);
    case 'factory':
      return renderFactoryScreen(route, idx, ctx);
    case 'trends':
      return renderTrendsScreen(route, idx);
    case 'about':
      return renderAboutScreen(route, idx);
    case 'queue':
      return renderQueueScreen(route, idx);
    case 'catalogue':
    case 'throughput':
      return renderPortfolioScreen(route, idx);
    case 'brief':
      return renderBriefScreen(route, idx);
    case 'live':
      return renderLiveScreen(route, idx);
  }
}
