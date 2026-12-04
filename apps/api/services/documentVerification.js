export function parseManifest(text) {
  const manifest = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const [sha, ...rest] = line.split(/\s+/);
    manifest.set(rest.join(' ').replace(/^\*?\.\//, ''), sha);
  }
  return manifest;
}

// missingAtSource = no file in the BytePlus export, so the move can't be blamed for it.
export function reconcile({ rows, manifest, actual, storageKeys }) {
  const missingAtSource = [];
  const missingInStorage = [];
  const mismatched = [];
  for (const path of rows) {
    if (!manifest.has(path)) missingAtSource.push(path);
    else if (actual.get(path) == null) missingInStorage.push(path);
    else if (actual.get(path) !== manifest.get(path)) mismatched.push(path);
  }
  const rowSet = new Set(rows);
  const extraInStorage = storageKeys.filter((k) => !rowSet.has(k));
  const ok = !missingAtSource.length && !missingInStorage.length && !mismatched.length && !extraInStorage.length;
  return { ok, total: rows.length, missingAtSource, missingInStorage, mismatched, extraInStorage };
}
