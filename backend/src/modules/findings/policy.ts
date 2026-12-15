/**
 * Just enough of AWS's policy language to answer two questions the way AWS
 * itself answers them:
 *   - does this bucket policy grant access to the public?
 *   - does this IAM policy grant full admin (every action on every resource)?
 * Names and tags are never consulted.
 */

export interface Statement {
  Effect?: unknown;
  Principal?: unknown;
  NotPrincipal?: unknown;
  Action?: unknown;
  NotAction?: unknown;
  Resource?: unknown;
  NotResource?: unknown;
  Condition?: unknown;
}

/**
 * Policy documents arrive as objects, JSON strings, or (from some AWS APIs)
 * URL-encoded JSON strings. Anything unreadable yields no statements.
 */
export function statementsOf(document: unknown): Statement[] {
  let doc = document;
  if (typeof doc === 'string') {
    doc = parseJson(doc) ?? parseJson(safeDecode(doc));
  }
  if (!doc || typeof doc !== 'object') return [];
  const st = (doc as { Statement?: unknown }).Statement;
  const list = Array.isArray(st) ? st : st ? [st] : [];
  return list.filter((s): s is Statement => !!s && typeof s === 'object');
}

export function list(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [];
}

const isAllow = (s: Statement) => s.Effect === 'Allow';
const isDeny = (s: Statement) => s.Effect === 'Deny';

// ---- public access --------------------------------------------------------

/** "*", {"AWS": "*"} and {"AWS": ["*"]} all mean anyone. */
export function principalIsEveryone(principal: unknown): boolean {
  if (principal === '*') return true;
  if (principal && typeof principal === 'object' && !Array.isArray(principal)) {
    return list((principal as Record<string, unknown>).AWS).includes('*');
  }
  return false;
}

/**
 * Whether a condition limits a statement to callers you can trust, as S3 defines
 * it for "public": S3 starts from "public" and only calls a statement non-public
 * when it grants access to FIXED values (no wildcard, no policy variable) of one
 * of these keys. aws:SourceIp counts only for ranges no broader than /8 (IPv4) or
 * /32 (IPv6) (RFC 1918 private ranges are /8 or narrower, so they qualify).
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html
 *
 * The key alone is not enough, so the operator and the values are checked too:
 *  - negated operators (NotIpAddress, StringNotEquals, ...) admit everyone NOT
 *    listed, so they never restrict to a trusted set;
 *  - ...IfExists operators pass when the key is absent (a request from the
 *    internet has no aws:SourceVpc), so they do not restrict either;
 *  - values must be fixed: "vpc-*" or "${aws:username}" restrict nothing;
 *  - ForAllValues:... passes when the key is absent, so it restricts nothing.
 */
const RESTRICTING_CONDITION_KEYS = new Set(
  [
    'aws:SourceIp',
    'aws:SourceVpc',
    'aws:SourceVpce',
    'aws:SourceArn',
    'aws:SourceAccount',
    'aws:SourceOwner',
    'aws:SourceOrgID',
    'aws:SourceOrgPaths',
    'aws:PrincipalArn',
    'aws:PrincipalAccount',
    'aws:PrincipalOrgID',
    'aws:PrincipalOrgPaths',
    'aws:userid',
    's3:DataAccessPointArn',
    's3:DataAccessPointAccount',
  ].map((k) => k.toLowerCase()),
);

export function conditionRestrictsCaller(condition: unknown): boolean {
  if (!condition || typeof condition !== 'object') return false;
  for (const [rawOperator, operands] of Object.entries(condition as Record<string, unknown>)) {
    if (!operands || typeof operands !== 'object') continue;
    // ForAllValues:... is true when the request has no value for the key at all
    // (an anonymous caller has no aws:PrincipalOrgID), so it never restricts the
    // caller. ForAnyValue:... is false then, so it is judged like the plain operator.
    if (/^ForAllValues:/i.test(rawOperator)) continue;
    const operator = rawOperator.split(':').pop() ?? rawOperator;
    if (/Not/.test(operator) || /IfExists$/.test(operator) || operator === 'Null') continue;
    for (const [key, value] of Object.entries(operands as Record<string, unknown>)) {
      const k = key.toLowerCase();
      if (!RESTRICTING_CONDITION_KEYS.has(k)) continue;
      const values = list(value);
      if (values.length === 0) continue;
      if (values.every((v) => isFixedValue(k, v))) return true;
    }
  }
  return false;
}

function isFixedValue(key: string, value: string): boolean {
  if (value.includes('${')) return false; // policy variable
  if (key === 'aws:sourceip') return isNarrowCidr(value);
  if (key === 's3:dataaccesspointarn') {
    // A wildcard in the access point NAME is allowed, as long as the account is fixed.
    const m = /^arn:aws[\w-]*:s3:[^:*?]*:(\d{12}):accesspoint\/(.*)$/.exec(value);
    return !!m && !/[*?]/.test(value.slice(0, value.length - m[2].length));
  }
  return !/[*?]/.test(value);
}

/** Single IPs and CIDRs no broader than /8 (IPv4) or /32 (IPv6). */
export function isNarrowCidr(value: string): boolean {
  const [ip, prefixText] = value.trim().split('/');
  if (/[*?]/.test(value) || !ip) return false;
  const v6 = ip.includes(':');
  const prefix = prefixText === undefined ? (v6 ? 128 : 32) : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > (v6 ? 128 : 32)) return false;
  if (v6) return prefix >= 32;
  if (prefix >= 8) return true;
  return false; // broader than /8: public
}

/**
 * Statements that grant something to anyone on the internet: an Allow to "*",
 * or an Allow with NotPrincipal ("everyone except these"), which includes
 * anonymous callers. Either way, unless a condition restricts the caller.
 */
export function publicGrants(document: unknown): Statement[] {
  return statementsOf(document).filter(
    (s) => isAllow(s) && (principalIsEveryone(s.Principal) || s.NotPrincipal !== undefined) && !conditionRestrictsCaller(s.Condition),
  );
}

// ---- admin access ---------------------------------------------------------

const everything = (value: unknown) => list(value).some((v) => v === '*' || v === '*:*');

/**
 * Why a policy amounts to full admin, or null. Three shapes, each on every
 * resource:
 *   - every action ("*" or "*:*");
 *   - every IAM action ("iam:*"): the role can attach any policy to itself,
 *     so it can make itself admin in one call;
 *   - every action except a few (NotAction), unless IAM is among the
 *     exceptions: AWS's PowerUserAccess, for example, excludes iam:* and is
 *     not admin.
 */
export function adminGrant(document: unknown): string | null {
  for (const s of statementsOf(document)) {
    if (!isAllow(s) || !everything(s.Resource)) continue;
    const actions = list(s.Action).map((a) => a.toLowerCase());
    if (actions.includes('*') || actions.includes('*:*')) return 'allows every action';
    if (actions.includes('iam:*')) return 'allows iam:* on everything, so it can grant itself admin';
    if (s.NotAction !== undefined) {
      const excluded = list(s.NotAction).map((a) => a.toLowerCase());
      if (!excluded.some((a) => a === 'iam:*' || a === '*' || a.startsWith('iam:'))) {
        return `allows every action except ${excluded.join(', ') || 'none'}`;
      }
    }
  }
  return null;
}

/** True if the policy amounts to full admin (see adminGrant). */
export function grantsFullAdmin(document: unknown): boolean {
  return adminGrant(document) !== null;
}

/** An unconditional Deny of every action on every resource: cancels any Allow. */
export function deniesEverything(document: unknown): boolean {
  return statementsOf(document).some((s) => isDeny(s) && everything(s.Action) && everything(s.Resource) && !s.Condition);
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
