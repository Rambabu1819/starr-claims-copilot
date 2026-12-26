import test from 'node:test';
import assert from 'node:assert/strict';
import { sameName, looseSameName, detectSignals } from '../src/fraud/signals.js';

test('sameName tolerates OCR noise but not a different person', () => {
  assert.ok(sameName('Geeta Saxena wing if', 'Geeta Saxena'));
  assert.ok(sameName('Mohan Josh;', 'Mohan Joshi'));
  assert.ok(!sameName('Rekha Rao', 'Rekha Bhatt'));
  assert.ok(!sameName('Anita Rao', 'Anita Das'));
  assert.ok(sameName('Venkat Pijlja', 'Venkat Pillai')); // l/i/j confusion
  assert.ok(sameName('Anita Iver', 'Anita Iyer'));
});
test('looseSameName (handwriting) needs one matching name token', () => {
  assert.ok(looseSameName('Mohan Dye', 'Mohan Das'));
  assert.ok(!looseSameName('Suresh Reddy', 'Mohan Das'));
});

const bill = { hospital: 'Apollo Lite Clinic', billNo: 'APO/2026/17113', billDate: '2026-11-27', patient: 'A B', declaredTotal: 100, sumLines: 100, reconciles: true };
const run = (claimId, history) => detectSignals({ claimId, policy: null, merged: { bill, admission: '2026-11-21', discharge: '2026-11-27' }, pages: [], history }).flags;
test('duplicate_bill flags only the later submission, and never a re-process of the same claim', () => {
  const h = [];
  assert.deepEqual(run('C1', h), []);
  assert.deepEqual(run('C2', h), ['duplicate_bill']); // same bill on a different claim
  assert.deepEqual(run('C1', h), []);                 // original re-processed: still clean
  assert.deepEqual(run('C2', h), ['duplicate_bill']); // copy re-processed: still flagged
});
