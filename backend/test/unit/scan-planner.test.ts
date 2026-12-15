import { describe, expect, it } from 'vitest';
import { planScan, sliceLabel } from '../../src/modules/discovery/scan-planner';
import { ResourceTypeDefinition } from '../../src/modules/resource-types/resource-type';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/registry';

describe('planScan', () => {
  it('every registry type: regional ones in every configured region, global ones once', () => {
    const slices = planScan(RESOURCE_TYPES, ['us-east-1', 'eu-west-1']);
    const regional = [...RESOURCE_TYPES.values()].filter((d) => d.scope === 'regional').length;
    const global = RESOURCE_TYPES.size - regional;
    expect(slices).toHaveLength(regional * 2 + global);
    expect(slices.filter((s) => s.type === 'iam:role')).toEqual([{ type: 'iam:role', region: null }]);
    expect(slices.filter((s) => s.type === 'ec2:vpc').map(sliceLabel)).toEqual(['ec2:vpc/us-east-1', 'ec2:vpc/eu-west-1']);
  });

  it('adding a type to the registry is all it takes for scans to read it', () => {
    const registry = new Map<string, ResourceTypeDefinition>([
      ['ec2:vpc', { type: 'ec2:vpc', scope: 'regional', relationships: () => [] }],
      ['dynamodb:table', { type: 'dynamodb:table', scope: 'regional', optional: true, relationships: () => [] }],
    ]);
    expect(planScan(registry, ['us-east-1']).map(sliceLabel)).toEqual(['ec2:vpc/us-east-1', 'dynamodb:table/us-east-1']);
  });

  it('only optional types are the ones not in the documented list (ec2:snapshot)', () => {
    expect([...RESOURCE_TYPES.values()].filter((d) => d.optional).map((d) => d.type)).toEqual(['ec2:snapshot']);
  });
});
