/**
 * Arrow-key movement between the search box and its results (#326). The two
 * live in different subtrees (top bar vs. page), so they meet through the DOM.
 */
const RESULT = "[data-search-result]";
const BOX = "[data-search-box]";

export function focusSearchBox(): void {
  document.querySelector<HTMLInputElement>(BOX)?.focus();
}

/** Returns false when there is no result to focus. */
export function focusFirstResult(): boolean {
  const first = document.querySelector<HTMLElement>(RESULT);
  first?.focus();
  return !!first;
}

/** Move `delta` results from `from`; stepping above the first enters the box. */
export function focusSiblingResult(from: HTMLElement, delta: 1 | -1): void {
  const all = [...document.querySelectorAll<HTMLElement>(RESULT)];
  const next = all.indexOf(from) + delta;
  if (next < 0) focusSearchBox();
  else all[next]?.focus();
}
