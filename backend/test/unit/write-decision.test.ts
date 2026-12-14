import { describe, expect, it } from 'vitest';
import { StoredState, decideDelete, decideUpsert } from '../../src/modules/inventory-store/write-decision';

const live = (version: number): StoredState => ({ version, deleted: false, deletedReason: null });
const deletedByEvent = (version: number): StoredState => ({ version, deleted: true, deletedReason: 'deletion-event' });
const deletedByAbsence = (version: number): StoredState => ({ version, deleted: true, deletedReason: 'absent-from-scan' });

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
    ['inferred deletion, same version reappears: inference was wrong', deletedByAbsence(4), 4, 'update'],
    ['inferred deletion, older version: still deleted', deletedByAbsence(4), 3, 'deleted-newer'],
  ] as const)('%s', (_name, stored, incoming, expected) => {
    expect(decideUpsert(stored, incoming)).toBe(expected);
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
