import { ResourceTypeDefinition, arr, each, links, obj } from './resource-type';

/**
 * Every resource type the system scans, stores and receives events for.
 * Field names are AWS API names (as the inventory returns them).
 */
const definitions: ResourceTypeDefinition[] = [
  // ---- networking ---------------------------------------------------------
  { type: 'ec2:vpc', scope: 'regional', relationships: () => [] },
  {
    type: 'ec2:subnet',
    scope: 'regional',
    relationships: (a) => links(['in-vpc', a.VpcId]),
  },
  {
    type: 'ec2:route-table',
    scope: 'regional',
    // The main-table association (Main: true, no SubnetId) is kept in the
    // attributes; findings resolve which subnets fall back to it.
    relationships: (a) =>
      links(
        ['in-vpc', a.VpcId],
        ...each('associated-with-subnet', arr(a.Associations).map((x) => obj(x).SubnetId)),
        ...each('routes-to', arr(a.Routes).map((x) => obj(x).GatewayId).filter((g) => g !== 'local')),
        ...each('routes-to', arr(a.Routes).map((x) => obj(x).NatGatewayId)),
      ),
  },
  {
    type: 'ec2:internet-gateway',
    scope: 'regional',
    relationships: (a) => links(...each('attached-to-vpc', arr(a.Attachments).map((x) => obj(x).VpcId))),
  },
  {
    type: 'ec2:security-group',
    scope: 'regional',
    relationships: (a) => links(['in-vpc', a.VpcId]),
  },

  // ---- compute and storage ------------------------------------------------
  {
    type: 'ec2:instance',
    scope: 'regional',
    relationships: (a) =>
      links(
        ['in-subnet', a.SubnetId],
        ['in-vpc', a.VpcId],
        ...each('has-security-group', arr(a.SecurityGroups).map((x) => obj(x).GroupId)),
        ['uses-instance-profile', obj(a.IamInstanceProfile).Arn ?? obj(a.IamInstanceProfile).Id],
        ...each('has-volume', arr(a.BlockDeviceMappings).map((x) => obj(obj(x).Ebs).VolumeId)),
      ),
  },
  {
    type: 'ec2:volume',
    scope: 'regional',
    relationships: (a) => links(...each('attached-to-instance', arr(a.Attachments).map((x) => obj(x).InstanceId))),
  },
  {
    type: 'ec2:address',
    scope: 'regional',
    relationships: (a) => links(['associated-with-instance', a.InstanceId], ['associated-with-interface', a.NetworkInterfaceId]),
  },
  {
    // Not in the brief's list: the worked example of adding a type.
    type: 'ec2:snapshot',
    scope: 'regional',
    optional: true, // not in the documented type list; offered only by some accounts
    relationships: (a) => links(['snapshot-of-volume', a.VolumeId]),
  },
  {
    type: 'rds:db-instance',
    scope: 'regional',
    relationships: (a) =>
      links(
        ['in-vpc', obj(a.DBSubnetGroup).VpcId],
        ...each('in-subnet', arr(obj(a.DBSubnetGroup).Subnets).map((x) => obj(x).SubnetIdentifier)),
        ...each('has-security-group', arr(a.VpcSecurityGroups).map((x) => obj(x).VpcSecurityGroupId)),
      ),
  },
  {
    type: 'lambda:function',
    scope: 'regional',
    relationships: (a) =>
      links(
        ['uses-role', a.Role],
        ...each('in-subnet', arr(obj(a.VpcConfig).SubnetIds)),
        ...each('has-security-group', arr(obj(a.VpcConfig).SecurityGroupIds)),
      ),
  },

  // ---- global -------------------------------------------------------------
  { type: 's3:bucket', scope: 'global', relationships: () => [] },
  {
    type: 'iam:role',
    scope: 'global',
    // Inline policies (RolePolicyList) live inside the role itself.
    relationships: (a) => links(...each('has-policy', arr(a.AttachedPolicies).map((x) => obj(x).PolicyArn))),
  },
  { type: 'iam:policy', scope: 'global', relationships: () => [] },
  {
    type: 'iam:instance-profile',
    scope: 'global',
    relationships: (a) => links(...each('has-role', arr(a.Roles).map((x) => obj(x).Arn))),
  },
];

export const RESOURCE_TYPES: ReadonlyMap<string, ResourceTypeDefinition> = new Map(definitions.map((d) => [d.type, d]));

export function resourceType(type: string): ResourceTypeDefinition | undefined {
  return RESOURCE_TYPES.get(type);
}
