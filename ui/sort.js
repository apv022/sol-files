// Only the browser's display order changes. Folders always lead and have
// no file size or modified date, so keep them alphabetical for those sorts.
export const sorts = [
  ['az', 'Name A–Z'], ['za', 'Name Z–A'],
  ['new', 'Modified newest first'], ['old', 'Modified oldest first'],
  ['small', 'Size smallest first'], ['large', 'Size largest first'],
];
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function ordered(entries, mode) {
  const field = mode === 'new' || mode === 'old' ? 'mtime' : mode === 'small' || mode === 'large' ? 'size' : '';
  const known = n => Number.isFinite(n) && (field === 'mtime' ? n !== 0 : n >= 0);
  return entries.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    if (field && a.type === 'file') {
      const x = a[field], y = b[field];
      if (known(x) !== known(y)) return known(x) ? -1 : 1;
      if (known(x) && x !== y) return mode === 'new' || mode === 'large' ? y - x : x - y;
    }
    const byName = names.compare(a.name, b.name) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return mode === 'za' ? -byName : byName;
  });
}
