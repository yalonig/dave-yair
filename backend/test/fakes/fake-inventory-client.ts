import { InventoryClient } from '../../src/modules/inventory-client/inventory-client';
import { AccessDeniedError, InvalidCursorError, InventoryRequestError } from '../../src/modules/inventory-client/inventory.errors';
import { Page, Resource, ScanSlice } from '../../src/modules/inventory-client/inventory.types';

/** What the fake account offers. Like the real API, a type it does not offer is rejected with a 400. */
export interface FakeAccount {
  regions: string[];
  resourceTypes: { type: string; scope: 'global' | 'regional' }[];
}

/**
 * In-memory InventoryClient for tests of scans, events and findings.
 * Holds an account as a list of resources and can deny slices, fail calls,
 * or reject cursors, so tests can drive every path the real API has.
 */
export class FakeInventoryClient implements InventoryClient {
  readonly resources = new Map<string, Resource>();
  readonly denied = new Set<string>();
  /** Errors to throw on upcoming listPage calls, consumed in order. */
  readonly listFailures: Error[] = [];
  readonly calls: { method: string; arg: string }[] = [];
  /** Errors thrown on every listPage call for one slice ('type|region' or 'type|global'). */
  readonly sliceFailures = new Map<string, Error>();
  constructor(
    private readonly account: FakeAccount,
    private readonly pageSize = 2,
  ) {}

  put(...resources: Resource[]): this {
    for (const r of resources) this.resources.set(r.arn, r);
    return this;
  }

  failSlice(type: string, region: string | null, err: Error): this {
    this.sliceFailures.set(key({ type, region }), err);
    return this;
  }

  remove(arn: string): this {
    this.resources.delete(arn);
    return this;
  }

  deny(type: string, region: string | null): this {
    this.denied.add(key({ type, region }));
    return this;
  }

  async listPage(slice: ScanSlice, cursor: string | null): Promise<Page> {
    this.calls.push({ method: 'listPage', arg: `${key(slice)}@${cursor ?? 'start'}` });
    const failure = this.listFailures.shift() ?? this.sliceFailures.get(key(slice));
    if (failure) throw failure;
    if (!this.account.resourceTypes.some((t) => t.type === slice.type)) {
      throw new InventoryRequestError(`type is required and must be one of: ${this.account.resourceTypes.map((t) => t.type).join(', ')}`, 400, 'ValidationError');
    }
    if (this.denied.has(key(slice))) throw new AccessDeniedError(`denied ${key(slice)}`, 403, 'AccessDenied');

    const all = [...this.resources.values()]
      // Global types are listed once, whatever region each resource reports
      // (an S3 bucket is global but carries its own region, as in the real API).
      .filter((r) => r.type === slice.type && (slice.region === null || r.region === slice.region))
      .sort((a, b) => a.arn.localeCompare(b.arn));
    let start = 0;
    if (cursor !== null) {
      const [cursorSlice, after] = cursor.split('|after|');
      if (cursorSlice !== key(slice)) throw new InvalidCursorError('cursor belongs to another slice', 400, 'InvalidCursor');
      start = all.findIndex((r) => r.arn > after);
      if (start === -1) start = all.length;
    }
    const items = all.slice(start, start + this.pageSize);
    const hasMore = start + this.pageSize < all.length;
    const last = items[items.length - 1];
    return {
      resources: structuredClone(items),
      nextCursor: hasMore && last ? `${key(slice)}|after|${last.arn}` : null,
    };
  }

  async get(arn: string): Promise<Resource | null> {
    this.calls.push({ method: 'get', arg: arn });
    const r = this.resources.get(arn);
    if (!r) return null;
    const scope = this.account.resourceTypes.find((t) => t.type === r.type)?.scope;
    if (this.denied.has(key({ type: r.type, region: scope === 'global' ? null : r.region }))) {
      throw new AccessDeniedError(`denied ${r.type}`, 403, 'AccessDenied');
    }
    return structuredClone(r);
  }
}

function key(slice: ScanSlice): string {
  return `${slice.type}|${slice.region ?? 'global'}`;
}
