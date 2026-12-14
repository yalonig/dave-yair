import { describe, expect, it } from 'vitest';
import { planScan, sliceLabel } from '../../src/modules/discovery/scan-planner';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/registry';

describe('planScan', () => {
  it('with a catalog: supported types only, regional in every region, global once', () => {
    const plan = planScan(
      RESOURCE_TYPES,
      {
        regions: ['us-east-1', 'eu-west-1'],
        resourceTypes: [
          { type: 'ec2:vpc', scope: 'regional' },
          { type: 's3:bucket', scope: 'global' },
          { type: 'dynamodb:table', scope: 'regional' },
        ],
      },
      ['ignored'],
    );
    expect(plan.source).toBe('catalog');
    expect(plan.slices.map(sliceLabel)).toEqual(['ec2:vpc/us-east-1', 'ec2:vpc/eu-west-1', 's3:bucket/global']);
    expect(plan.unsupportedTypes).toEqual(['dynamodb:table']);
  });

  it('a type we support but the account does not offer (snapshots off) is not scanned', () => {
    const plan = planScan(RESOURCE_TYPES, { regions: ['us-east-1'], resourceTypes: [{ type: 'ec2:volume', scope: 'regional' }] }, []);
    expect(plan.slices.map(sliceLabel)).toEqual(['ec2:volume/us-east-1']);
  });

  it('without a catalog: every supported type in the configured regions', () => {
    const plan = planScan(RESOURCE_TYPES, null, ['us-east-1', 'eu-west-1']);
    expect(plan.source).toBe('registry-fallback');
    const regional = [...RESOURCE_TYPES.values()].filter((d) => d.scope === 'regional').length;
    const global = RESOURCE_TYPES.size - regional;
    expect(plan.slices).toHaveLength(regional * 2 + global);
    expect(plan.slices.filter((s) => s.type === 'iam:role')).toEqual([{ type: 'iam:role', region: null }]);
  });
});
