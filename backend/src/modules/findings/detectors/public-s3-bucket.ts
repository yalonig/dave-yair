import { obj } from '../../resource-types/resource-type';
import { Detector, DetectedProblem } from '../detector';
import { list, publicGrants } from '../policy';

/**
 * A bucket is public when anyone on the internet can reach it, as S3 decides:
 *   - its bucket policy has an Allow for Principal "*" (or {"AWS": "*"}) that
 *     no restricting condition (source IP, VPC, account, org...) narrows, and
 *     the bucket's PublicAccessBlock does not set RestrictPublicBuckets, which
 *     makes S3 ignore such statements for anyone outside the account; or
 *   - its ACL grants AllUsers / AuthenticatedUsers, and IgnorePublicAcls is off.
 * Deny statements never make a bucket public (a "Deny * unless TLS" is common).
 * BlockPublicPolicy only stops a NEW public policy from being put; it does not
 * neutralise one already in place, so it is not consulted.
 */
const PUBLIC_GROUPS = ['http://acs.amazonaws.com/groups/global/AllUsers', 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'];

export const publicS3Bucket: Detector = {
  kind: 'public-s3-bucket',
  title: 'S3 bucket is publicly accessible',
  severity: 'critical',
  resourceTypes: ['s3:bucket'],
  detect(model) {
    const problems: DetectedProblem[] = [];
    for (const bucket of model.ofType('s3:bucket')) {
      const a = bucket.attributes;
      const block = obj(a.PublicAccessBlock);
      const viaPolicy = block.RestrictPublicBuckets === true ? [] : publicGrants(a.Policy);
      const grants = [...(Array.isArray(a.Grants) ? a.Grants : []), ...(Array.isArray(obj(a.Acl).Grants) ? (obj(a.Acl).Grants as unknown[]) : [])];
      const viaAcl =
        block.IgnorePublicAcls === true
          ? []
          : grants.filter((g) => PUBLIC_GROUPS.includes(String(obj(obj(g).Grantee).URI ?? '')));
      if (viaPolicy.length === 0 && viaAcl.length === 0) continue;
      problems.push({
        arn: bucket.arn,
        details: {
          bucket: a.Name ?? bucket.id,
          publicPolicyStatements: viaPolicy.map((s) => ({ actions: list(s.Action), resources: list(s.Resource) })),
          publicAclGrants: viaAcl.map((g) => ({ grantee: obj(obj(g).Grantee).URI, permission: obj(g).Permission })),
          publicAccessBlock: Object.keys(block).length ? block : null,
        },
      });
    }
    return { problems, undetermined: [] };
  },
};
