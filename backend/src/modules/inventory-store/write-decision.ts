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
  /** For an inferred deletion: start of the complete scan that did not return it. */
  absentAsOf?: Date | null;
}

export type DeletionReason = 'deletion-event' | 'absent-from-scan';

export type UpsertDecision =
  | 'create' //       never seen: insert
  | 'update' //       incoming is newer: overwrite
  | 'same' //         same version: nothing changes (a duplicate, or a scan re-reading it)
  | 'stale' //        we hold a newer version: ignore the payload
  | 'deleted-newer' // we hold a deletion at least as new: stay deleted
  | 'gone'; //         never seen, and a complete scan that started after the copy did not find it

/**
 * @param asOf when the incoming copy was known to be true: null for a read of
 *   the present (a scan page, or a resource fetched by GET), or the event's
 *   occurredAt for a resource carried inside a webhook, which may be delayed.
 * @param goneSince for an ARN we have never stored: the start of the latest
 *   COMPLETE scan that read its slice (and so did not return it), if any.
 */
export function decideUpsert(
  stored: StoredState | null,
  incomingVersion: number,
  asOf: Date | null = null,
  goneSince: Date | null = null,
): UpsertDecision {
  if (!stored) {
    // A delayed webhook about a resource we never saw, when a complete scan that
    // started after the event read its slice without finding it: it was created
    // and deleted in between. Creating it now would leave a ghost.
    if (asOf !== null && goneSince !== null && asOf.getTime() <= goneSince.getTime()) return 'gone';
    return 'create';
  }
  if (stored.deleted && stored.deletedReason === 'absent-from-scan') {
    // We never saw a deletion version: the scan only showed it gone. The copy
    // proves the resource exists only if it is newer evidence than that scan:
    // a read of the present, or an event that happened after the scan started.
    // A delayed event from before then only shows it existed before the scan.
    if (incomingVersion < stored.version) return 'deleted-newer';
    if (asOf === null) return 'update';
    if (stored.absentAsOf && asOf.getTime() > stored.absentAsOf.getTime()) return 'update';
    return 'deleted-newer';
  }
  if (stored.deleted) {
    // A deletion event carries a real version: only a newer one (changed after it) wins.
    return incomingVersion > stored.version ? 'update' : 'deleted-newer';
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
