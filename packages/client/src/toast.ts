let timer = 0;

/** A short message at the bottom of the screen, announced politely and gone after a few seconds. */
export function toast(text: string, ms = 3000): void {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.className = 'toast';
    t.setAttribute('role', 'status');
    document.body.append(t);
  }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(timer);
  timer = window.setTimeout(() => (t!.hidden = true), ms);
}
