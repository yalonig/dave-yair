import { describe, expect, it } from 'vitest';
import { adminIamRole } from '../../src/modules/findings/detectors/admin-iam-role';
import { instanceInPublicSubnet } from '../../src/modules/findings/detectors/instance-in-public-subnet';
import { publicEbsSnapshot } from '../../src/modules/findings/detectors/public-ebs-snapshot';
import { publicS3Bucket } from '../../src/modules/findings/detectors/public-s3-bucket';
import { unattachedEbsVolume, unattachedElasticIp } from '../../src/modules/findings/detectors/unattached-resources';
import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { modelOf, res } from '../support/fixtures';

const flagged = (d: { detect: (m: any) => { problems: { arn: string }[] } }, ...rs: Resource[]) =>
  d.detect(modelOf(rs)).problems.map((p) => p.arn);
const policy = (...Statement: object[]) => JSON.stringify({ Version: '2012-10-17', Statement });
const allowAll = { Sid: 'PublicRead', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*' };
const blockAll = { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true };
const bucket = (name: string, attrs: Record<string, unknown>, tags: Record<string, string> = {}) => ({ ...res('s3:bucket', name, 'us-east-1', { Name: name, ...attrs }), tags });

describe('public S3 bucket', () => {
  it('Allow to Principal "*" with no public access block: public', () => {
    const b = bucket('site', { Policy: policy(allowAll), PublicAccessBlock: null });
    expect(flagged(publicS3Bucket, b)).toEqual([b.arn]);
  });

  it('{"AWS": "*"} and {"AWS": ["*"]} mean everyone too; a policy object works as well as a string', () => {
    const a = bucket('a', { Policy: policy({ ...allowAll, Principal: { AWS: '*' } }) });
    const b = bucket('b', { Policy: { Statement: [{ ...allowAll, Principal: { AWS: ['*'] } }] } });
    expect(flagged(publicS3Bucket, a, b)).toEqual([a.arn, b.arn]);
  });

  it('TRAP: Deny to Principal "*" (deny insecure transport) is not public', () => {
    const logs = bucket('logs', {
      Policy: policy({ Sid: 'DenyInsecureTransport', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
    });
    expect(flagged(publicS3Bucket, logs)).toEqual([]);
  });

  it('TRAP: a public policy neutralised by RestrictPublicBuckets is not public', () => {
    expect(flagged(publicS3Bucket, bucket('downloads', { Policy: policy(allowAll), PublicAccessBlock: blockAll }))).toEqual([]);
  });

  it('BlockPublicPolicy alone does not neutralise a policy already in place', () => {
    const b = bucket('x', { Policy: policy(allowAll), PublicAccessBlock: { ...blockAll, RestrictPublicBuckets: false } });
    expect(flagged(publicS3Bucket, b)).toEqual([b.arn]);
  });

  it('a condition pinning callers (source IP, org) makes it not public; aws:SecureTransport does not', () => {
    const ip = bucket('ip', { Policy: policy({ ...allowAll, Condition: { IpAddress: { 'aws:SourceIp': '10.0.0.0/8' } } }) });
    const org = bucket('org', { Policy: policy({ ...allowAll, Condition: { StringEquals: { 'aws:PrincipalOrgID': 'o-123' } } }) });
    const tls = bucket('tls', { Policy: policy({ ...allowAll, Condition: { Bool: { 'aws:SecureTransport': 'true' } } }) });
    expect(flagged(publicS3Bucket, ip, org, tls)).toEqual([tls.arn]);
  });

  it('REVIEW: Allow with NotPrincipal ("everyone except these") is public; Deny with it is not', () => {
    const except = { Sid: 'AllButOne', Effect: 'Allow', NotPrincipal: { AWS: 'arn:aws:iam::123456789012:root' }, Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*' };
    const allowExcept = bucket('allow-except', { Policy: policy(except) });
    const denyExcept = bucket('deny-except', { Policy: policy({ ...except, Effect: 'Deny' }) });
    const fencedExcept = bucket('fenced-except', { Policy: policy({ ...except, Condition: { StringEquals: { 'aws:SourceVpc': 'vpc-1' } } }) });
    expect(flagged(publicS3Bucket, allowExcept, denyExcept, fencedExcept)).toEqual([allowExcept.arn]);
  });

  it('REVIEW: a condition restricts only with FIXED values of a trusted key, as S3 defines "public"', () => {
    const cond = (name: string, Condition: object) => bucket(name, { Policy: policy({ ...allowAll, Condition }) });
    const cases: [string, object, boolean][] = [
      // [name, condition, public?]
      ['ip-any', { IpAddress: { 'aws:SourceIp': '0.0.0.0/0' } }, true],
      ['ip-half', { IpAddress: { 'aws:SourceIp': '0.0.0.0/1' } }, true],
      ['ip-slash7', { IpAddress: { 'aws:SourceIp': '10.0.0.0/7' } }, true],
      ['ip-slash8', { IpAddress: { 'aws:SourceIp': '10.0.0.0/8' } }, false],
      ['ip-one', { IpAddress: { 'aws:SourceIp': '203.0.113.7' } }, false],
      ['ip-mixed', { IpAddress: { 'aws:SourceIp': ['203.0.113.0/24', '0.0.0.0/0'] } }, true], // one broad value opens it
      ['ip6-any', { IpAddress: { 'aws:SourceIp': '::/0' } }, true],
      ['ip6-32', { IpAddress: { 'aws:SourceIp': '2001:db8::/32' } }, false],
      ['not-ip', { NotIpAddress: { 'aws:SourceIp': '203.0.113.0/24' } }, true], // everyone else
      ['vpc-wild', { StringLike: { 'aws:SourceVpc': 'vpc-*' } }, true], // AWS's own example
      ['vpc-fixed', { StringEquals: { 'aws:SourceVpc': 'vpc-91237329' } }, false],
      ['vpc-ifexists', { StringEqualsIfExists: { 'aws:SourceVpc': 'vpc-91237329' } }, true], // absent key passes
      ['org-not', { StringNotEquals: { 'aws:PrincipalOrgID': 'o-123' } }, true],
      ['org-var', { StringEquals: { 'aws:PrincipalOrgID': '${aws:PrincipalTag/org}' } }, true],
      ['org-any', { 'ForAnyValue:StringEquals': { 'aws:PrincipalOrgPaths': 'o-1/r-1/ou-1/' } }, false],
      ['org-all', { 'ForAllValues:StringEquals': { 'aws:PrincipalOrgID': 'o-123' } }, true], // passes with no org at all
      ['ap-name-wild', { StringLike: { 's3:DataAccessPointArn': 'arn:aws:s3:us-west-2:123456789012:accesspoint/*' } }, false],
      ['ap-acct-wild', { StringLike: { 's3:DataAccessPointArn': 'arn:aws:s3:us-west-2:*:accesspoint/*' } }, true],
    ];
    const buckets = cases.map(([name, c]) => cond(name, c));
    const flaggedArns = new Set(flagged(publicS3Bucket, ...buckets));
    for (const [i, [name, , isPublic]] of cases.entries()) {
      expect(flaggedArns.has(buckets[i].arn), name).toBe(isPublic);
    }
  });

  it('an ACL grant to AllUsers is public unless IgnorePublicAcls', () => {
    const grant = { Grantee: { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }, Permission: 'READ' };
    const open = bucket('acl', { Grants: [grant] });
    const ignored = bucket('acl2', { Grants: [grant], PublicAccessBlock: { IgnorePublicAcls: true } });
    expect(flagged(publicS3Bucket, open, ignored)).toEqual([open.arn]);
  });

  it('TRAP: names and tags are ignored', () => {
    const lying = bucket('public-website', { Policy: null }, { Visibility: 'public', Name: 'public-website' });
    expect(flagged(publicS3Bucket, lying)).toEqual([]);
  });
});

describe('IAM role with admin access', () => {
  const admin = res('iam:policy', 'ANPA1', 'global', { Arn: 'arn:aws:iam::aws:policy/AdministratorAccess', Document: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } });
  admin.arn = 'arn:aws:iam::aws:policy/AdministratorAccess';
  const readOnly = { ...res('iam:policy', 'ANPA2', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: ['s3:Get*', 'ec2:Describe*'], Resource: '*' }] } }), arn: 'arn:aws:iam::aws:policy/ReadOnlyLike' };
  const role = (name: string, attrs: Record<string, unknown>) => ({ ...res('iam:role', `AROA${name}`, 'global', { RoleName: name, ...attrs }), arn: `arn:aws:iam::123456789012:role/${name}` });
  const attached = (...arns: string[]) => ({ AttachedPolicies: arns.map((PolicyArn) => ({ PolicyArn, PolicyName: PolicyArn.split('/').pop() })) });

  it('AdministratorAccess attached', () => {
    const r = role('ci-deploy', attached(admin.arn));
    expect(flagged(adminIamRole, r, admin)).toEqual([r.arn]);
  });

  it('AdministratorAccess attached, before the policy resource itself was read: still admin (known AWS policy)', () => {
    const r = role('ci-deploy', attached(admin.arn));
    expect(flagged(adminIamRole, r)).toEqual([r.arn]);
  });

  it('inline policy allowing * on *', () => {
    const r = role('legacy-batch', { RolePolicyList: [{ PolicyName: 'legacy-full-access', PolicyDocument: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }] });
    expect(flagged(adminIamRole, r)).toEqual([r.arn]);
  });

  it('customer-managed policy whose document allows "*:*" on "*"', () => {
    const p = { ...res('iam:policy', 'ANPA9', 'global', { Document: JSON.stringify({ Statement: { Effect: 'Allow', Action: '*:*', Resource: ['*'] } }) }), arn: 'arn:aws:iam::123456789012:policy/god-mode' };
    const r = role('ops', attached(p.arn));
    expect(flagged(adminIamRole, r, p)).toEqual([r.arn]);
  });

  it('REVIEW: a stale copy of an attached customer policy makes the role undetermined; AWS AdministratorAccess stays known', () => {
    const p = { ...res('iam:policy', 'ANPA9', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }), arn: 'arn:aws:iam::123456789012:policy/god-mode' };
    const custom = role('ops', attached(p.arn));
    const aws = role('ci', attached(admin.arn));
    const stalePolicies = [{ type: 'iam:policy', region: 'global', since: new Date() }];
    expect(adminIamRole.detect(modelOf([custom, aws, p, admin], stalePolicies))).toEqual({
      problems: [expect.objectContaining({ arn: aws.arn })],
      undetermined: [custom.arn],
    });
  });

  // REVIEW: admin detection missed shapes that amount to admin.
  it.each([
    ['iam:* on everything: can grant itself admin', [{ Effect: 'Allow', Action: 'iam:*', Resource: '*' }], true],
    ['IAM:* in any case', [{ Effect: 'Allow', Action: ['s3:*', 'IAM:*'], Resource: '*' }], true],
    ['everything except a few non-IAM actions (NotAction)', [{ Effect: 'Allow', NotAction: ['s3:DeleteBucket'], Resource: '*' }], true],
    ['PowerUserAccess shape: NotAction excludes iam:*', [{ Effect: 'Allow', NotAction: ['iam:*', 'organizations:*'], Resource: '*' }], false],
    ['NotAction excluding some IAM actions', [{ Effect: 'Allow', NotAction: ['iam:CreateUser'], Resource: '*' }], false],
    ['iam:* on one role only', [{ Effect: 'Allow', Action: 'iam:*', Resource: 'arn:aws:iam::123456789012:role/x' }], false],
    ['iam:PassRole alone', [{ Effect: 'Allow', Action: 'iam:PassRole', Resource: '*' }], false],
  ] as const)('%s', (_name, Statement, isAdmin) => {
    const r = role('shaped', { RolePolicyList: [{ PolicyName: 'p', PolicyDocument: { Statement } }] });
    expect(flagged(adminIamRole, r)).toEqual(isAdmin ? [r.arn] : []);
  });

  it('the finding says why an admin-equivalent policy counts', () => {
    const p = { ...res('iam:policy', 'ANPA7', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: 'iam:*', Resource: '*' }] } }), arn: 'arn:aws:iam::123456789012:policy/iam-admin' };
    const r = role('ops2', attached(p.arn));
    const [problem] = adminIamRole.detect(modelOf([r, p])).problems;
    expect(problem.details.grantedBy).toEqual([`attached policy ${p.arn} (allows iam:* on everything, so it can grant itself admin)`]);
  });

  it('broad but not admin (service wildcards) is not flagged; neither is a role NAMED admin', () => {
    const r = role('admin', attached(readOnly.arn));
    expect(flagged(adminIamRole, r, readOnly)).toEqual([]);
  });

  it('an unconditional Deny * cancels it; a non-admin permissions boundary caps it', () => {
    const denied = role('denied', { ...attached(admin.arn), RolePolicyList: [{ PolicyName: 'deny', PolicyDocument: { Statement: [{ Effect: 'Deny', Action: '*', Resource: '*' }] } }] });
    const bounded = role('bounded', { ...attached(admin.arn), PermissionsBoundary: { PermissionsBoundaryArn: readOnly.arn } });
    expect(flagged(adminIamRole, denied, bounded, admin, readOnly)).toEqual([]);
  });

  it('an attached policy we cannot read yet: undetermined, not "fine"', () => {
    const r = role('mystery', attached('arn:aws:iam::123456789012:policy/not-read-yet'));
    expect(adminIamRole.detect(modelOf([r]))).toEqual({ problems: [], undetermined: [r.arn] });
  });

  it('reports what uses it: instances through an instance profile, Lambdas through their role', () => {
    const r = role('ops-automation', attached(admin.arn));
    const profile = { ...res('iam:instance-profile', 'AIPA1', 'global', { Roles: [{ RoleName: 'ops-automation', Arn: r.arn }] }), arn: 'arn:aws:iam::123456789012:instance-profile/ops' };
    const instance = res('ec2:instance', 'i-1', 'us-east-1', { IamInstanceProfile: { Arn: profile.arn, Id: 'AIPA1' } });
    const fn = res('lambda:function', 'cleanup', 'eu-west-1', { Role: r.arn });
    const [p] = adminIamRole.detect(modelOf([r, admin, profile, instance, fn])).problems;
    expect(p.details.usedBy).toEqual(
      [
        { type: 'ec2:instance', arn: instance.arn, via: profile.arn },
        { type: 'lambda:function', arn: fn.arn },
      ].sort((a, b) => a.arn.localeCompare(b.arn)),
    );
  });
});

describe('EC2 instance in a public subnet', () => {
  const vpc = 'vpc-1';
  const subnet = (id: string, attrs: Record<string, unknown> = {}, tags: Record<string, string> = {}) => ({ ...res('ec2:subnet', id, 'us-east-1', { SubnetId: id, VpcId: vpc, ...attrs }), tags });
  const table = (id: string, assoc: object[], routes: object[]) =>
    res('ec2:route-table', id, 'us-east-1', { RouteTableId: id, VpcId: vpc, Associations: assoc, Routes: [{ DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local', State: 'active' }, ...routes] });
  const toIgw = { DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1', State: 'active' };
  const instance = (id: string, subnetId: string, attrs: Record<string, unknown> = {}, tags: Record<string, string> = {}) =>
    ({ ...res('ec2:instance', id, 'us-east-1', { InstanceId: id, SubnetId: subnetId, VpcId: vpc, State: { Name: 'running' }, ...attrs }), tags });

  it('explicitly associated route table with 0.0.0.0/0 -> igw: public', () => {
    const i = instance('i-1', 'subnet-pub');
    expect(flagged(instanceInPublicSubnet, i, subnet('subnet-pub'), table('rtb-pub', [{ SubnetId: 'subnet-pub', Main: false }], [toIgw]))).toEqual([i.arn]);
  });

  it('TRAP: subnet with no explicit association uses the MAIN table; if that routes to an igw it is public, whatever the tags say', () => {
    const i = instance('i-2', 'subnet-c', { PublicIpAddress: '52.1.2.3' }, { Tier: 'private' });
    const main = table('rtb-main', [{ Main: true }], [toIgw]);
    const [p] = instanceInPublicSubnet.detect(modelOf([i, subnet('subnet-c', { MapPublicIpOnLaunch: false }, { Tier: 'private' }), main])).problems;
    expect(p).toMatchObject({ arn: i.arn, details: { association: 'main', routeTableId: 'rtb-main', publicIp: '52.1.2.3' } });
  });

  it('an explicit private table wins over a public main table', () => {
    const i = instance('i-3', 'subnet-priv');
    const main = table('rtb-main', [{ Main: true }], [toIgw]);
    const priv = table('rtb-priv', [{ SubnetId: 'subnet-priv', Main: false }], [{ DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: 'nat-1', State: 'active' }]);
    expect(flagged(instanceInPublicSubnet, i, subnet('subnet-priv'), main, priv)).toEqual([]);
  });

  it('TRAP: MapPublicIpOnLaunch without an internet route is not public; nor is a blackhole igw route', () => {
    const a = instance('i-4', 'subnet-a');
    const b = instance('i-5', 'subnet-b');
    const ta = table('rtb-a', [{ SubnetId: 'subnet-a' }], []);
    const tb = table('rtb-b', [{ SubnetId: 'subnet-b' }], [{ ...toIgw, State: 'blackhole' }]);
    expect(flagged(instanceInPublicSubnet, a, b, subnet('subnet-a', { MapPublicIpOnLaunch: true }), subnet('subnet-b'), ta, tb)).toEqual([]);
  });

  it('IPv6 default route to an igw counts', () => {
    const i = instance('i-6', 'subnet-6');
    expect(flagged(instanceInPublicSubnet, i, subnet('subnet-6'), table('rtb-6', [{ SubnetId: 'subnet-6' }], [{ DestinationIpv6CidrBlock: '::/0', GatewayId: 'igw-1', State: 'active' }]))).toEqual([i.arn]);
  });

  it('subnet or routing not known: undetermined; terminated instances are skipped', () => {
    const unknown = instance('i-7', 'subnet-never-seen');
    const gone = instance('i-8', 'subnet-pub', { State: { Name: 'terminated' } });
    const result = instanceInPublicSubnet.detect(modelOf([unknown, gone, subnet('subnet-pub'), table('rtb', [{ SubnetId: 'subnet-pub' }], [toIgw])]));
    expect(result).toEqual({ problems: [], undetermined: [unknown.arn] });
  });

  // REVIEW: the freeze used to look only at the finding's own resource.
  it('REVIEW: a stale route table or subnet (its slice unreadable since) makes the instance undetermined', () => {
    const i = instance('i-9', 'subnet-pub');
    const all = [i, subnet('subnet-pub'), table('rtb-pub', [{ SubnetId: 'subnet-pub' }], [toIgw])];
    const lost = new Date();
    // Route tables unreadable since `lost`; our copy (no newer write) predates it.
    expect(instanceInPublicSubnet.detect(modelOf(all, [{ type: 'ec2:route-table', region: 'us-east-1', since: lost }])))
      .toEqual({ problems: [], undetermined: [i.arn] });
    expect(instanceInPublicSubnet.detect(modelOf(all, [{ type: 'ec2:subnet', region: 'us-east-1', since: lost }])))
      .toEqual({ problems: [], undetermined: [i.arn] });
    // Another region's tables being unreadable changes nothing here.
    expect(flagged(instanceInPublicSubnet, ...all)).toEqual([i.arn]);
    expect(instanceInPublicSubnet.detect(modelOf(all, [{ type: 'ec2:route-table', region: 'eu-west-1', since: lost }])).problems).toHaveLength(1);
  });
});

describe('unattached EBS volumes, Elastic IPs, public snapshots', () => {
  it('volume with no live attachment (State available): flagged; attached: not; tags ignored', () => {
    const free = { ...res('ec2:volume', 'vol-1', 'us-east-1', { State: 'available', Attachments: [] }), tags: { Name: 'in-use-do-not-delete' } };
    const used = res('ec2:volume', 'vol-2', 'us-east-1', { State: 'in-use', Attachments: [{ InstanceId: 'i-1', State: 'attached' }] });
    const detaching = res('ec2:volume', 'vol-3', 'us-east-1', { Attachments: [{ InstanceId: 'i-1', State: 'detached' }] });
    expect(flagged(unattachedEbsVolume, free, used, detaching)).toEqual([free.arn, detaching.arn]);
  });

  it('Elastic IP with no association: flagged; TRAP: tagged "old-nat-eip" but associated: not', () => {
    const idle = res('ec2:address', 'eipalloc-1', 'eu-west-1', { PublicIp: '1.2.3.4' });
    const used = { ...res('ec2:address', 'eipalloc-2', 'eu-west-1', { AssociationId: 'eipassoc-1', InstanceId: 'i-1' }), tags: { Name: 'old-nat-eip' } };
    const onEni = res('ec2:address', 'eipalloc-3', 'eu-west-1', { NetworkInterfaceId: 'eni-1' });
    expect(flagged(unattachedElasticIp, idle, used, onEni)).toEqual([idle.arn]);
  });

  it('snapshot shared with Group "all": public; shared with one account: not', () => {
    const pub = res('ec2:snapshot', 'snap-1', 'us-east-1', { CreateVolumePermission: [{ Group: 'all' }] });
    const one = res('ec2:snapshot', 'snap-2', 'us-east-1', { CreateVolumePermission: [{ UserId: '111122223333' }] });
    const none = res('ec2:snapshot', 'snap-3', 'us-east-1', { CreateVolumePermission: [] });
    expect(flagged(publicEbsSnapshot, pub, one, none)).toEqual([pub.arn]);
  });
});
