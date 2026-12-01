/** The device reports full local page order, not the relay head it last saw.
 * Compare against its own last valid report, never a document/ink timestamp. */
export function notebookPageIds(doc: { type?: unknown; pages?: unknown }): string[] | null {
  const pages = doc.pages;
  if (doc.type !== "notebook" || !Array.isArray(pages) || !pages.length) return null;
  const ids: string[] = [];
  for (const page of pages) {
    if (typeof page?.id !== "string" || !page.id) return null;
    ids.push(page.id);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

/** Apply only changes from a tablet's own view. A stale view may delete pages
 * it actually saw, not simply everything it lacks. Keep unseen sibling pages
 * in their current slots if the tablet reordered only its own known pages.
 * Retain deletion evidence across tablet replacement or re-pairing. */
export function mergeNotebookCatalogue(
  current: string[], incoming: string[] | null, observed: string[] | undefined,
  deleted: Set<string>,
): string[] {
  if (!incoming || !observed) return current;
  const seen = new Set(observed);
  const received = new Set(incoming);
  const live = current.filter(id => !seen.has(id) || received.has(id));
  const known = new Set([...current, ...observed, ...deleted]);
  const additions = incoming.filter(id => !known.has(id));
  if (!live.length && !additions.length) return current; // no empty/retired-only catalogue
  for (const id of current) if (seen.has(id) && !received.has(id)) deleted.add(id);

  if (current.length === observed.length && current.every((id, i) => id === observed[i])) {
    return incoming.filter(id => !deleted.has(id)); // exact base: take the complete, intentional order
  }

  const editable = new Set(live.filter(id => seen.has(id)));
  const before = observed.filter(id => editable.has(id));
  const after = incoming.filter(id => editable.has(id));
  // Bringing the same order as the last report must NOT undo a sibling reorder.
  if (after.some((id, i) => id !== before[i])) {
    let i = 0;
    return live.map(id => editable.has(id) ? after[i++]! : id).concat(additions);
  }
  return live.concat(additions);
}
