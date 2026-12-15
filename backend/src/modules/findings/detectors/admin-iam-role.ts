import { arr, obj, str } from '../../resource-types/resource-type';
import { AccountModel, ModelResource } from '../account-model';
import { Detector, DetectedProblem } from '../detector';
import { adminGrant, deniesEverything } from '../policy';

/** Known by ARN, so a role is judged even before the policy resource itself has been read. */
const AWS_ADMIN_POLICY = 'arn:aws:iam::aws:policy/AdministratorAccess';

/**
 * A role has admin access when its permissions allow every action on every
 * resource, or amount to it (iam:* on everything, or everything except a few
 * non-IAM actions: see adminGrant): from an attached managed policy (AWS or
 * customer), or from an inline policy. An unconditional Deny * cancels it, and so does a permissions
 * boundary that is not itself admin (effective = policies AND boundary).
 *
 * "What uses it": EC2 instances (instance -> instance profile -> role) and
 * Lambda functions (function -> execution role), stored as evidence on the
 * finding: an admin role that a public-facing instance runs as is the worst case.
 */
export const adminIamRole: Detector = {
  kind: 'iam-role-admin-access',
  title: 'IAM role has full administrator access',
  severity: 'critical',
  resourceTypes: ['iam:role'],
  detect(model) {
    const problems: DetectedProblem[] = [];
    const undetermined: string[] = [];

    for (const role of model.ofType('iam:role')) {
      const a = role.attributes;
      const sources: string[] = [];
      let unknownPolicy = false;

      for (const p of arr(a.AttachedPolicies)) {
        const arn = str(obj(p).PolicyArn);
        if (!arn) continue;
        const verdict = policyIsAdmin(model, arn);
        if (verdict === 'unknown') unknownPolicy = true;
        else if (verdict) sources.push(verdict === true ? `attached policy ${arn}` : `attached policy ${arn} (${verdict})`);
      }
      for (const p of arr(a.RolePolicyList)) {
        const why = adminGrant(obj(p).PolicyDocument);
        if (why) sources.push(why === 'allows every action' ? `inline policy ${str(obj(p).PolicyName) ?? '(unnamed)'}` : `inline policy ${str(obj(p).PolicyName) ?? '(unnamed)'} (${why})`);
      }
      const denied = arr(a.RolePolicyList).some((p) => deniesEverything(obj(p).PolicyDocument));

      const boundaryArn = str(obj(a.PermissionsBoundary).PermissionsBoundaryArn);
      const boundary = boundaryArn ? policyIsAdmin(model, boundaryArn) : true;

      if (sources.length > 0 && !denied && isAdmin(boundary)) {
        problems.push({ arn: role.arn, details: { role: a.RoleName ?? role.id, grantedBy: sources, usedBy: usersOf(model, role) } });
      } else if (sources.length === 0 && unknownPolicy) {
        // An attached policy we have not read yet might be the admin one: do not resolve on a guess.
        undetermined.push(role.arn);
      } else if (sources.length > 0 && boundary === 'unknown') {
        undetermined.push(role.arn);
      }
    }
    return { problems, undetermined };
  },
};

/**
 * 'unknown' when we have no copy of the policy, or only a stale one (the policy
 * slice became unreadable after we read it: it may have changed since).
 * AWS's AdministratorAccess is known by its ARN either way.
 */
function policyIsAdmin(model: AccountModel, policyArn: string): true | false | 'unknown' | string {
  if (policyArn === AWS_ADMIN_POLICY) return true;
  const policy = model.find(policyArn);
  if (!policy || model.isStale(policy)) return 'unknown';
  const why = adminGrant(policy.attributes.Document);
  return why === null ? false : why === 'allows every action' ? true : why;
}

/** Everything that runs with this role's permissions. */
function usersOf(model: AccountModel, role: ModelResource): { type: string; arn: string; via?: string }[] {
  const users: { type: string; arn: string; via?: string }[] = [];
  for (const fn of model.referencing(role, 'uses-role')) users.push({ type: fn.type, arn: fn.arn });
  for (const profile of model.referencing(role, 'has-role')) {
    for (const instance of model.referencing(profile, 'uses-instance-profile')) {
      users.push({ type: instance.type, arn: instance.arn, via: profile.arn });
    }
  }
  return users.sort((x, y) => x.arn.localeCompare(y.arn));
}

/** An admin verdict: full admin (true) or admin-equivalent (the reason why). */
function isAdmin(verdict: boolean | string): boolean {
  return verdict === true || (typeof verdict === 'string' && verdict !== 'unknown');
}
