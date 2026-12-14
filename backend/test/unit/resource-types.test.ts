import { describe, expect, it } from 'vitest';
import { RESOURCE_TYPES, resourceType } from '../../src/modules/resource-types/registry';

/** Attribute shapes copied from the real simulator (one per type). */
const rel = (type: string, attributes: Record<string, unknown>) => resourceType(type)!.relationships(attributes);

describe('resource type registry', () => {
  it('covers every type the brief lists, plus ec2:snapshot, with the right scope', () => {
    const global = ['s3:bucket', 'iam:role', 'iam:policy', 'iam:instance-profile'];
    const regional = ['ec2:vpc', 'ec2:subnet', 'ec2:route-table', 'ec2:internet-gateway', 'ec2:security-group', 'ec2:instance', 'ec2:volume', 'ec2:address', 'ec2:snapshot', 'rds:db-instance', 'lambda:function'];
    for (const t of global) expect(resourceType(t)?.scope, t).toBe('global');
    for (const t of regional) expect(resourceType(t)?.scope, t).toBe('regional');
    expect(RESOURCE_TYPES.size).toBe(global.length + regional.length);
  });

  it('instance: subnet, vpc, security groups, instance profile (by ARN), volumes', () => {
    expect(
      rel('ec2:instance', {
        SubnetId: 'subnet-1',
        VpcId: 'vpc-1',
        SecurityGroups: [{ GroupId: 'sg-1' }, { GroupId: 'sg-2' }],
        IamInstanceProfile: { Arn: 'arn:aws:iam::1:instance-profile/web', Id: 'AIPA1' },
        BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-1' } }],
      }),
    ).toEqual([
      { kind: 'in-subnet', target: 'subnet-1' },
      { kind: 'in-vpc', target: 'vpc-1' },
      { kind: 'has-security-group', target: 'sg-1' },
      { kind: 'has-security-group', target: 'sg-2' },
      { kind: 'uses-instance-profile', target: 'arn:aws:iam::1:instance-profile/web' },
      { kind: 'has-volume', target: 'vol-1' },
    ]);
  });

  it('route table: subnet associations, gateways, but not the "local" route or the main association', () => {
    expect(
      rel('ec2:route-table', {
        VpcId: 'vpc-1',
        Associations: [{ RouteTableAssociationId: 'a1', Main: true }, { RouteTableAssociationId: 'a2', SubnetId: 'subnet-1', Main: false }],
        Routes: [
          { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local' },
          { DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' },
        ],
      }),
    ).toEqual([
      { kind: 'in-vpc', target: 'vpc-1' },
      { kind: 'associated-with-subnet', target: 'subnet-1' },
      { kind: 'routes-to', target: 'igw-1' },
    ]);
  });

  it('lambda: role by ARN, VPC subnets and security groups', () => {
    expect(
      rel('lambda:function', {
        Role: 'arn:aws:iam::1:role/exec',
        VpcConfig: { SubnetIds: ['subnet-1', 'subnet-2'], SecurityGroupIds: ['sg-1'] },
      }).map((r) => `${r.kind}:${r.target}`),
    ).toEqual(['uses-role:arn:aws:iam::1:role/exec', 'in-subnet:subnet-1', 'in-subnet:subnet-2', 'has-security-group:sg-1']);
  });

  it('IAM: role -> attached policies, profile -> roles; inline policies stay inside the role', () => {
    expect(
      rel('iam:role', {
        AttachedPolicies: [{ PolicyName: 'Admin', PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }],
        RolePolicyList: [{ PolicyName: 'inline', PolicyDocument: {} }],
      }),
    ).toEqual([{ kind: 'has-policy', target: 'arn:aws:iam::aws:policy/AdministratorAccess' }]);
    expect(rel('iam:instance-profile', { Roles: [{ RoleName: 'r', Arn: 'arn:aws:iam::1:role/r' }] })).toEqual([
      { kind: 'has-role', target: 'arn:aws:iam::1:role/r' },
    ]);
  });

  it('volume, address, database, snapshot', () => {
    expect(rel('ec2:volume', { Attachments: [{ InstanceId: 'i-1', State: 'attached' }] })).toEqual([{ kind: 'attached-to-instance', target: 'i-1' }]);
    expect(rel('ec2:volume', { Attachments: [] })).toEqual([]);
    expect(rel('ec2:address', { AllocationId: 'eipalloc-1', InstanceId: 'i-1' })).toEqual([{ kind: 'associated-with-instance', target: 'i-1' }]);
    expect(
      rel('rds:db-instance', {
        VpcSecurityGroups: [{ VpcSecurityGroupId: 'sg-1' }],
        DBSubnetGroup: { VpcId: 'vpc-1', Subnets: [{ SubnetIdentifier: 'subnet-1' }] },
      }).map((r) => r.kind),
    ).toEqual(['in-vpc', 'in-subnet', 'has-security-group']);
    expect(rel('ec2:snapshot', { VolumeId: 'vol-1' })).toEqual([{ kind: 'snapshot-of-volume', target: 'vol-1' }]);
  });

  it('tolerates missing or malformed attributes instead of throwing', () => {
    for (const def of RESOURCE_TYPES.values()) {
      expect(def.relationships({})).toEqual([]);
      expect(def.relationships({ SecurityGroups: 'oops', Attachments: null, VpcConfig: 7, Routes: [null, 3] })).toBeInstanceOf(Array);
    }
  });
});
