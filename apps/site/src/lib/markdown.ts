/**
 * A deliberately small Markdown renderer for page copy: headings (## and ###), paragraphs, lists,
 * **bold**, *italic*, `code` and [links](https://…). Everything is escaped first; no raw HTML passes.
 * Links are kept only for http(s), mailto and site-relative URLs.
 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One line or paragraph of inline Markdown, escaped: `code`, **bold**, *italic*, [links](…). */
export function inline(s: string): string {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
    const u = url.replace(/&amp;/g, '&');
    if (!/^(https?:\/\/|mailto:|\/(?!\/))/.test(u)) return text;
    return `<a href="${esc(u)}">${text}</a>`;
  });
  return out;
}

export interface MdBlock { html: string; placeholder: boolean; heading: boolean }

export function markdown(src: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  for (const raw of src.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const b = raw.trim();
    if (!b) continue;
    const h = b.match(/^(#{2,3})\s+(.*)$/);
    if (h) {
      blocks.push({ html: `<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`, placeholder: false, heading: true });
      continue;
    }
    if (/^[-*]\s/.test(b)) {
      const items = b.split('\n').map((l) => l.replace(/^[-*]\s+/, '')).map((l) => `<li>${inline(l)}</li>`).join('');
      blocks.push({ html: `<ul>${items}</ul>`, placeholder: false, heading: false });
      continue;
    }
    const placeholder = /^\[[^\]]+\]$/.test(b);
    blocks.push({ html: `<p${placeholder ? ' class="placeholder"' : ''}>${inline(b.replace(/\n/g, ' '))}</p>`, placeholder, heading: false });
  }
  return blocks;
}

export function readingMinutes(src: string): number {
  return Math.max(1, Math.round(src.split(/\s+/).filter(Boolean).length / 230));
}
