import { describe, expect, it } from 'vitest';
import { RECORD_TYPES, type BriefHistory, type MetaDoc, type PortfolioDoc } from '@loop/contract';
import { filterPortfolio, renderPortfolio } from '../src/screens/portfolio.ts';

const brief = (name: string, title = name, more: Partial<BriefHistory> = {}) =>
  ({ name, title, family: name, models: ['claude-opus-5-5'], jobs: [], planned: [], status: 'done', ...more }) as unknown as BriefHistory;

describe('brief search', () => {
  const entries = [
    brief('pr-jackson-core-1693-3242c3', 'Pool return when read and close throw'),
    brief('pr-jackson-databind-12-ab', 'Getter order', { status: 'queued' }),
    brief('queue-upkeep', '09 · Keep the queue moving', { jobs: [{ id: 'job-77f' }] } as unknown as Partial<BriefHistory>),
  ];
  const found = (query: string) => filterPortfolio(entries, new URL(`https://x.test/briefs?${query}`)).map((r) => r.name.slice(0, 16));

  it('finds words in any order, across fields, whether joined by spaces or dashes', () => {
    expect(found('q=jackson')).toHaveLength(2);
    for (const q of ['jackson core', 'jackson-core', 'CORE  jackson', 'pool 1693', 'core claude opus', 'jack cor']) {
      expect(found(`q=${encodeURIComponent(q)}`), q).toEqual(['pr-jackson-core-']);
    }
    expect(found('q=job-77f')).toEqual(['queue-upkeep']);
    expect(found('q=jackson+queue')).toEqual([]);
  });

  it('narrows alongside the filters, and an empty search hides nothing', () => {
    expect(found('q=jackson&status=queued')).toEqual(['pr-jackson-datab']);
    for (const q of ['', 'q=', 'q=-', 'q=+']) expect(found(q)).toHaveLength(3);
  });

  it('marks what matched, and nothing else', () => {
    const meta = { asOf: new Date().toISOString(), coverage: Object.fromEntries(RECORD_TYPES.map((k) => [k, 'complete'])) } as unknown as MetaDoc;
    const page = (q: string) => renderPortfolio(new URL(`https://x.test/briefs?q=${encodeURIComponent(q)}`), meta, { entries } as unknown as PortfolioDoc);
    const title = (q: string) => /class="t">(.*?)<\/span>/.exec(page(q))![1];
    expect(title('pool RETURN')).toBe('<mark>Pool</mark> <mark>return</mark> when read and close throw');
    expect(title('jackson-core t')).toBe('Pool return when read and close <mark>t</mark>hrow'); // one letter: only where a word starts
    expect(page('core jackson')).toContain('pr-<mark>jackson</mark>-<mark>core</mark>-1693');
    expect(page('77f')).toContain('job job-<mark>77f</mark>'); // a job ID is listed only when it is why the brief is here
    expect(page('')).not.toMatch(/<mark>|job-77f/);
    expect(page('<b>')).not.toContain('<b>');
  });
});
