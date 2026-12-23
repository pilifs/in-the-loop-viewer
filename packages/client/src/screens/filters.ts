/** The filter panel for the three Proofs lists: one renderer for the server, in-app navigation and <filter-panel>. */
import { href } from '@loop/contract/canonical';
import { escHtml, int } from '@loop/contract/format';
import { countLabel, current, filterGroups, GROUP_LABEL, listed, readFilters, VIEW_PATH, type FilterData, type FilterGroup, type View } from '@loop/contract/viewer';

type Copy = (key: string, fallback?: string) => string;

/** A list this long gets a search box. */
const SEARCH_FROM = 8;

/** Nothing when no filter could narrow the list. */
export function renderFilterPanel(view: View, url: URL, data: FilterData, t: Copy): string {
  if (!filterGroups(view, readFilters(url), data).length) return '';
  return `<filter-panel view="${view}" q="${escHtml(url.search)}">${filterPanelBody(view, url, data, t)}</filter-panel>`;
}

export function filterPanelBody(view: View, url: URL, data: FilterData, t: Copy): string {
  const path = VIEW_PATH[view];
  const f = readFilters(url);
  const cur = current(url);
  delete cur.show;
  const result = escHtml(countLabel(view, listed(view, f, data)));

  const option = (key: string, o: FilterGroup['options'][number]) => {
    const link = o.count || o.chosen
      ? ` href="${escHtml(href(path, cur, { [key]: o.chosen ? null : o.value }))}"${o.chosen ? ' aria-current="true"' : ''}`
      : ' role="link" aria-disabled="true"';
    const find = key === 'project' ? ` data-find="${escHtml(`${o.label} ${o.owner ?? ''}`.toLowerCase())}"` : '';
    return `<a class="opt" data-part="${escHtml(o.value)}" data-k="${key}"${find}${link}><span class="t">${escHtml(o.label)}</span><span class="n" style="min-width:${int(o.of).length}ch">${int(o.count)}</span></a>`;
  };
  const projects = (options: FilterGroup['options']) => {
    const matching = options.filter((o) => o.count || o.chosen);
    const search = options.length > SEARCH_FROM
      ? `<input type="search" class="proj-search" aria-label="Search projects" placeholder="Search ${matching.length} ${matching.length === 1 ? 'project' : 'projects'}" autocomplete="off" />`
      : '';
    // As tall as the whole list would need, up to a few rows, so choices elsewhere never resize the panel.
    return `${search}<div class="proj-list" data-still style="--rows:${Math.min(options.length, 5.5)}">${matching.map((o) => option('project', o)).join('')}${matching.length ? '' : '<p class="small">No project matches your other filters.</p>'}<p class="small none" role="status" hidden>No project here matches that.</p></div>`;
  };

  return `<div id="filters" class="fpanel" popover role="dialog" aria-label="Filters">
    <div class="fp-head"><b>Filters</b><button type="button" class="fp-x" popovertarget="filters" popovertargetaction="hide" aria-label="Close filters">×</button></div>
    <div class="fp-groups">${filterGroups(view, f, data)
      .map(
        ({ key, options }) => `<div class="fg" data-part="${key}" role="group" aria-label="${escHtml(GROUP_LABEL[key])}">
          <span class="label">${escHtml(GROUP_LABEL[key])}</span>
          ${key === 'project' ? projects(options) : `<div class="opts">${options.map((o) => option(key, o)).join('')}</div>`}
          ${key === 'source' ? `<span class="small">${escHtml(t('proofs.synthetic-note'))}</span>` : ''}
          ${key === 'source' && view === 'projects' ? `<span class="small">${escHtml(t('projects.pick-note'))}</span>` : ''}
        </div>`,
      )
      .join('')}</div>
    <div class="fp-foot">
      <a class="fp-clear" href="${escHtml(href(path, cur.sort ? { sort: cur.sort } : {}))}">Clear all</a>
      <span class="label fp-count">${result}</span>
      <a class="btn solid fp-show" href="${escHtml(href(path, cur))}">Show <span class="fp-n">${result}</span></a>
    </div>
  </div>`;
}
