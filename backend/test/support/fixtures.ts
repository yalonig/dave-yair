import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/registry';
import type { FakeAccount } from '../fakes/fake-inventory-client';

/** Minimal valid resources for tests. Attributes default to empty. */
export function res(type: string, id: string, region: string, attributes: Record<string, unknown> = {}, version = 1): Resource {
  const service = type.split(':')[0];
  const arn =
    region === 'global'
      ? `arn:aws:${service}::123456789012:${type.split(':')[1]}/${id}`
      : `arn:aws:${service}:${region}:123456789012:${type.split(':')[1]}/${id}`;
  return { arn, id, type, region, accountId: '123456789012', tags: {}, version, lastModified: '2026-01-01T00:00:00.000Z', attributes };
}

/**
 * An account shaped like the simulator's: every documented type in the given
 * regions. Optional types (ec2:snapshot) only with `snapshots`, as the sim
 * offers them only when SIM_ENABLE_SNAPSHOTS is on.
 */
export function simAccount(regions: string[], opts: { snapshots?: boolean } = {}): FakeAccount {
  return {
    regions,
    resourceTypes: [...RESOURCE_TYPES.values()]
      .filter((d) => !d.optional || opts.snapshots)
      .map((d) => ({ type: d.type, scope: d.scope })),
  };
}

/** A queue stand-in that records what was sent, so tests can run the jobs themselves. */
export class RecordingQueue {
  readonly sent: { name: string; data: any; singletonKey?: string }[] = [];
  async send(name: string, data: object, opts: { singletonKey?: string } = {}) {
    this.sent.push({ name, data, singletonKey: opts.singletonKey });
    return 'job-id';
  }
  take(name: string) {
    const jobs = this.sent.filter((j) => j.name === name);
    for (const j of jobs) this.sent.splice(this.sent.indexOf(j), 1);
    return jobs.map((j) => j.data);
  }
}

import { AccountModel, ModelResource, UnreadableSlice } from '../../src/modules/findings/account-model';
import { resourceType } from '../../src/modules/resource-types/registry';

/** Builds an AccountModel from resources, deriving edges with the real registry. */
export function modelOf(resources: Resource[], unreadable: UnreadableSlice[] = []): AccountModel {
  const live: ModelResource[] = resources.map((r) => ({ arn: r.arn, id: r.id, type: r.type, region: r.region, tags: r.tags, attributes: r.attributes }));
  const edges = resources.flatMap((r) => (resourceType(r.type)?.relationships(r.attributes) ?? []).map((e) => ({ from: r.arn, kind: e.kind, target: e.target })));
  return new AccountModel(live, edges, unreadable);
}
