import { describe, expect, it } from 'vitest';
import { InvalidCursorError, RetriesExhaustedError } from '../../src/modules/inventory-client/inventory.errors';
import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { listSlice } from '../../src/modules/inventory-client/list-slice';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';

const catalog = { regions: ['us-east-1'], resourceTypes: [{ type: 'ec2:vpc', scope: 'regional' as const }] };
const vpc = (n: number): Resource => ({
  arn: `arn:aws:ec2:us-east-1:123456789012:vpc/vpc-${n}`,
  id: `vpc-${n}`,
  type: 'ec2:vpc',
  region: 'us-east-1',
  accountId: '123456789012',
  tags: {},
  version: 1,
  lastModified: '2025-01-01T00:00:00.000Z',
  attributes: {},
});

async function collect(it: AsyncGenerator<{ resources: Resource[] }>) {
  const ids: string[] = [];
  for await (const p of it) ids.push(...p.resources.map((r) => r.id));
  return ids;
}

describe('listSlice', () => {
  it('follows nextCursor to the last page', async () => {
    const fake = new FakeInventoryClient(catalog, 2).put(vpc(1), vpc(2), vpc(3), vpc(4), vpc(5));
    expect(await collect(listSlice(fake, { type: 'ec2:vpc', region: 'us-east-1' }))).toEqual(['vpc-1', 'vpc-2', 'vpc-3', 'vpc-4', 'vpc-5']);
    expect(fake.calls.filter((c) => c.method === 'listPage')).toHaveLength(3);
  });

  it('starts over once when a cursor is rejected', async () => {
    const fake = new FakeInventoryClient(catalog, 2).put(vpc(1), vpc(2), vpc(3));
    const gen = listSlice(fake, { type: 'ec2:vpc', region: 'us-east-1' }, { onRestart: (n) => restarts.push(n) });
    const restarts: number[] = [];
    const first = await gen.next(); // page 1
    fake.listFailures.push(new InvalidCursorError('expired', 400, 'InvalidCursor'));
    const rest = await collect(gen);
    expect((first.value as { resources: Resource[] }).resources.map((r) => r.id)).toEqual(['vpc-1', 'vpc-2']);
    expect(rest).toEqual(['vpc-1', 'vpc-2', 'vpc-3']); // replayed from the start: safe, writes are version-guarded
    expect(restarts).toEqual([1]);
  });

  it('fails the slice on a second rejected cursor', async () => {
    const fake = new FakeInventoryClient(catalog, 1).put(vpc(1), vpc(2), vpc(3));
    const gen = listSlice(fake, { type: 'ec2:vpc', region: 'us-east-1' });
    await gen.next();
    fake.listFailures.push(new InvalidCursorError('x', 400, 'InvalidCursor'));
    await gen.next(); // restarted: page 1 again
    fake.listFailures.push(new InvalidCursorError('x', 400, 'InvalidCursor'));
    await expect(gen.next()).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('lets other errors through untouched', async () => {
    const fake = new FakeInventoryClient(catalog).put(vpc(1));
    fake.listFailures.push(new RetriesExhaustedError('down', 6, 'status 503'));
    await expect(collect(listSlice(fake, { type: 'ec2:vpc', region: 'us-east-1' }))).rejects.toBeInstanceOf(RetriesExhaustedError);
  });
});
