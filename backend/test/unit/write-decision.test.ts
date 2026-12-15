import { describe, expect, it } from 'vitest';
import { StoredState, decideDelete, decideUpsert } from '../../src/modules/inventory-store/write-decision';

const live = (version: number): StoredState => ({ version, deleted: false, deletedReason: null });
const deletedByEvent = (version: number): StoredState => ({ version, deleted: true, deletedReason: 'deletion-event' });
const SCAN_START = new Date('2026-01-01T12:00:00Z');
const deletedByAbsence = (version: number): StoredState => ({ version, deleted: true, deletedReason: 'absent-from-scan', absentAsOf: SCAN_START });
const before = new Date(SCAN_START.getTime() - 60_000);
const after = new Date(SCAN_START.getTime() + 60_000);

describe('decideUpsert', () => {
  it.each([
    ['never seen', null, 1, 'create'],
    ['newer version', live(3), 4, 'update'],
    ['newer by a gap (missed events)', live(3), 7, 'update'],
    ['same version: duplicate event or re-scan', live(3), 3, 'same'],
    ['older version: late event', live(5), 4, 'stale'],
    ['older than a deletion event', deletedByEvent(6), 5, 'deleted-newer'],
    ['same version as a deletion event', deletedByEvent(6), 6, 'deleted-newer'],
    ['newer than a deletion: changed again after it', deletedByEvent(6), 7, 'update'],
    ['inferred deletion, a scan or fetch sees the same version: inference was wrong', deletedByAbsence(4), 4, 'update'],
    ['inferred deletion, older version: still deleted', deletedByAbsence(4), 3, 'deleted-newer'],
  ] as const)('%s', (_name, stored, incoming, expected) => {
    expect(decideUpsert(stored, incoming)).toBe(expected);
  });

  // REVIEW: a webhook's copy is only true as of the event's time. Delayed, it must
  // not undo the evidence of a scan that started after it happened.
  it.each([
    ['delayed event from before the scan, same version: stays deleted', deletedByAbsence(4), 4, before, 'deleted-newer'],
    ['delayed event from before the scan, newer version: stays deleted', deletedByAbsence(4), 5, before, 'deleted-newer'],
    ['event from after the scan started, same version: it exists', deletedByAbsence(4), 4, after, 'update'],
    ['event from after the scan started, newer version: it exists', deletedByAbsence(4), 5, after, 'update'],
    ['event at the very moment the scan started: the scan wins', deletedByAbsence(4), 4, SCAN_START, 'deleted-newer'],
    ['event, older version, after the scan: still stale', deletedByAbsence(4), 3, after, 'deleted-newer'],
    ['deletion event tombstone: event time does not matter, version does', deletedByEvent(6), 7, before, 'update'],
    ['live resource: event time does not matter', live(3), 4, before, 'update'],
  ] as const)('%s', (_name, stored, incoming, asOf, expected) => {
    expect(decideUpsert(stored, incoming, asOf)).toBe(expected);
  });
});

describe('decideUpsert for a resource never stored (fuzz-found)', () => {
  it.each([
    ['no complete scan has read its slice: create', null, before, 'create'],
    ['a complete scan read its slice AFTER the event happened, without it: gone', SCAN_START, before, 'gone'],
    ['the event happened after that scan started: create (it is new)', SCAN_START, after, 'create'],
    ['read of the present (no event time): always create', SCAN_START, null, 'create'],
  ] as const)('%s', (_name, goneSince, asOf, expected) => {
    expect(decideUpsert(null, 1, asOf, goneSince)).toBe(expected);
  });
});

describe('decideDelete', () => {
  it.each([
    ['never seen: keep a tombstone', null, 3, 'tombstone'],
    ['deletion is newer', live(4), 5, 'delete'],
    ['deletion older than what we hold', live(6), 5, 'stale'],
    ['deletion with the same version as a live copy', live(5), 5, 'stale'],
    ['duplicate deletion', deletedByEvent(5), 5, 'already-deleted'],
    ['inferred deletion confirmed by a real deletion event', deletedByAbsence(4), 5, 'delete'],
  ] as const)('%s', (_name, stored, version, expected) => {
    expect(decideDelete(stored, version)).toBe(expected);
  });
});
