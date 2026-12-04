import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, reconcile } from '../services/documentVerification.js';

const A = 'receipts/2026/10/a.pdf';
const B = 'documents/2026/11/b.png';
const manifest = new Map([[A, 'aaa'], [B, 'bbb']]);

test('parseManifest strips ./ and CRLF', () => {
  assert.deepEqual(parseManifest('abc  ./receipts/2026/10/x.pdf\r\n\n'), new Map([['receipts/2026/10/x.pdf', 'abc']]));
});

test('reconcile: all match is ok', () => {
  const r = reconcile({ rows: [A, B], manifest, actual: new Map([[A, 'aaa'], [B, 'bbb']]), storageKeys: [A, B] });
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
});

test('reconcile: row not in manifest is missingAtSource, not a copy failure', () => {
  const r = reconcile({ rows: [A, B], manifest: new Map([[A, 'aaa']]), actual: new Map([[A, 'aaa'], [B, 'bbb']]), storageKeys: [A, B] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missingAtSource, [B]);
  assert.deepEqual(r.missingInStorage, []);
  assert.deepEqual(r.mismatched, []);
});

test('reconcile: read failure (null) is missingInStorage', () => {
  const r = reconcile({ rows: [A, B], manifest, actual: new Map([[A, 'aaa'], [B, null]]), storageKeys: [A] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missingInStorage, [B]);
});

test('reconcile: sha differs is mismatched', () => {
  const r = reconcile({ rows: [A, B], manifest, actual: new Map([[A, 'aaa'], [B, 'zzz']]), storageKeys: [A, B] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.mismatched, [B]);
});

test('reconcile: storage key with no row is extraInStorage', () => {
  const r = reconcile({ rows: [A], manifest: new Map([[A, 'aaa']]), actual: new Map([[A, 'aaa']]), storageKeys: [A, B] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.extraInStorage, [B]);
});
