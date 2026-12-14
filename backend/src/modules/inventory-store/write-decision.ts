/**
 * The version rules, as pure functions. Every write to the account model
 * (from a scan page or from an event) goes through one of these, so a
 * duplicate or out-of-order delivery can never move a resource backwards.
 *
 * `version` goes up by one on every change, including deletion.
 */

/** What we hold for one ARN right now (null: never seen). */
export interface StoredState {
  version: number;
  deleted: boolean;
  /** Why it is deleted: 'deletion-event' carries a real version; 'absent-from-scan' is inferred. */
  deletedReason: DeletionReason | null;
}

export type DeletionReason = 'deletion-event' | 'absent-from-scan';

export type UpsertDecision =
  | 'create' //       never seen: insert
  | 'update' //       incoming is newer: overwrite
  | 'same' //         same version: nothing changes (a duplicate, or a scan re-reading it)
  | 'stale' //        we hold a newer version: ignore the payload
  | 'deleted-newer'; // we hold a deletion at least as new: stay deleted

export function decideUpsert(stored: StoredState | null, incomingVersion: number): UpsertDecision {
  if (!stored) return 'create';
  if (stored.deleted) {
    if (incomingVersion > stored.version) return 'update'; // changed after the deletion we know about
    // An inferred deletion keeps the last version we saw, so the same version
    // coming back means the inference was wrong: the resource exists.
    if (stored.deletedReason === 'absent-from-scan' && incomingVersion === stored.version) return 'update';
    return 'deleted-newer';
  }
  if (incomingVersion > stored.version) return 'update';
  if (incomingVersion === stored.version) return 'same';
  return 'stale';
}

export type DeleteDecision =
  | 'tombstone' //       never seen: store a deleted marker so a late create cannot revive it
  | 'delete' //          mark deleted at the deletion's version
  | 'already-deleted' // a duplicate of a deletion we applied
  | 'stale'; //          we hold a version at least as new as the deletion: ignore it

export function decideDelete(stored: StoredState | null, deletionVersion: number): DeleteDecision {
  if (!stored) return 'tombstone';
  if (stored.version >= deletionVersion) return stored.deleted ? 'already-deleted' : 'stale';
  return 'delete';
}
