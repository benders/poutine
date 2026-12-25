/**
 * Arrow-key movement between the search box and its results (#326). The two
 * live in different subtrees (top bar vs. page), so they meet through the DOM.
 */
const RESULT = "[data-search-result]";
const BOX = "[data-search-box]";

export function focusSearchBox(): void {
  document.querySelector<HTMLInputElement>(BOX)?.focus();
}

/** No-op while the rows shown still belong to the previous query. */
export function focusFirstResult(): void {
  const first = document.querySelector<HTMLElement>(RESULT);
  if (!first?.closest('[aria-busy="true"]')) first?.focus();
}

/** Move `delta` results from `from`; stepping above the first enters the box. */
export function focusSiblingResult(from: HTMLElement, delta: 1 | -1): void {
  const all = [...document.querySelectorAll<HTMLElement>(RESULT)];
  const next = all.indexOf(from) + delta;
  if (next < 0) focusSearchBox();
  else all[next]?.focus();
}
