import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JournalEntry, JournalEntryLine } from '../models/index.js';
import JournalEntryService from '../services/JournalEntryService.js';

function fakeLedger(existingIds) {
  const ledger = new Set(existingIds);
  const entry = (id) => ({ id, destroy: async () => ledger.delete(id) });
  mock.method(JournalEntry, 'findAll', async () => [...ledger].map(entry));
  mock.method(JournalEntryLine, 'destroy', async () => 1);
  return ledger;
}

test('repostAutoEntry: re-sending replaces the existing entry instead of adding a second', async () => {
  const ledger = fakeLedger([88]);
  await JournalEntryService.repostAutoEntry('invoice', 9, async () => ledger.add(89));
  assert.deepEqual([...ledger], [89]);
  mock.restoreAll();
});

test('repostAutoEntry: a failed post keeps the old entry', async () => {
  const ledger = fakeLedger([88]);
  await assert.rejects(
    JournalEntryService.repostAutoEntry('invoice', 9, async () => { throw new Error('unbalanced'); }),
    /unbalanced/,
  );
  assert.deepEqual([...ledger], [88]);
  mock.restoreAll();
});
