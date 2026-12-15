/** Safe, versioned observations carried on a v2 case. Earlier producers omit lifecycle entirely. */
export interface BriefExecution {
  phase: string;
  run: string;
  leg: number | null;
  started: string | null;
  ended: string | null;
  status: string;
  client: string | null;
  model: string | null;
  effort: string | null;
  settingsSource: 'recorded' | 'configured' | 'unknown';
  timeSource: 'watch' | 'journal' | 'queue' | 'unknown';
  jobs: string[];
  waiting: boolean | null;
  waitingMs?: number | null;
  usd: number | null;
  costSource: 'turns' | 'partial' | 'unknown';
}

export interface EarlySetupLimits {
  maxEarlySetups: number;
  maxPreparedAhead: number;
  paused: boolean;
}

/** The public boundaries of one attempt, independent of the foreground phase. */
export interface Preparation {
  state: 'reserved' | 'running' | 'waiting' | 'stopped' | 'ready' | 'blocked' | 'stale' | 'consumed' | 'cancelled';
  run: string | null;
  started: string | null;
  readyAt: string | null;
  foregroundAt: string | null;
  consumedAt: string | null;
  blockedAt: string | null;
  invalidatedAt: string | null;
  cancelledAt: string | null;
  draining?: boolean;
}

export interface BriefLifecycle {
  /** Oldest first. Billable legs live only under executions. */
  preparations?: Preparation[];
  v: 1;
  submitted: string | null;
  admission?: 'auto' | 'manual' | null;
  project: string | null;
  workflow: string | null;
  outcome: string | null;
  review: string | null;
  history: 'complete' | 'partial' | 'unknown';
  watcherInterventions?: number | null;
  stages: Array<{ step: string; at: string | null; source: 'journal' | 'watch' | 'queue' }>;
  executions: BriefExecution[];
}

/** A projection of admitted entries only. Never include private identifiers or source payloads. */
export interface BriefHistory {
  publication?: import('./records.ts').Publication;
  name: string;
  title: string;
  document: boolean;
  status: string;
  workflow: string | null;
  added: string | null;
  ended: string | null;
  family: string | null;
  planned: Array<{ setting: string; value: string }>;
  models: string[];
  sessions: number;
  sessionsByPhase: Array<{ phase: string; count: number }>;
  lifecycle: BriefLifecycle | null;
  progress: string[];
  jobs: Array<{ id: string; status: string; kind: string; fulfillment: string | null }>;
  relatedChanges: Array<{ key: string; label: string; outcomes: Record<string, number> }>;
  landings: Array<{ run: string; outcome: string | null; at: string | null; step: string | null }>;
}

export interface PortfolioDoc {
  v: 1;
  entries: BriefHistory[];
}
