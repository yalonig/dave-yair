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
 * Condition keys that pin a statement to known networks, accounts or
 * organisations. AWS does not consider a statement public when one of these
 * constrains it (aws:SecureTransport, by contrast, restricts nobody).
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
    'aws:username',
    's3:DataAccessPointArn',
    's3:DataAccessPointAccount',
  ].map((k) => k.toLowerCase()),
);

export function conditionRestrictsCaller(condition: unknown): boolean {
  if (!condition || typeof condition !== 'object') return false;
  for (const operands of Object.values(condition as Record<string, unknown>)) {
    if (!operands || typeof operands !== 'object') continue;
    for (const key of Object.keys(operands as Record<string, unknown>)) {
      if (RESTRICTING_CONDITION_KEYS.has(key.toLowerCase())) return true;
    }
  }
  return false;
}

/** Statements that grant something to anyone on the internet. */
export function publicGrants(document: unknown): Statement[] {
  return statementsOf(document).filter(
    (s) => isAllow(s) && principalIsEveryone(s.Principal) && !conditionRestrictsCaller(s.Condition),
  );
}

// ---- admin access ---------------------------------------------------------

const everything = (value: unknown) => list(value).some((v) => v === '*' || v === '*:*');

/** An Allow of every action on every resource. */
export function grantsFullAdmin(document: unknown): boolean {
  return statementsOf(document).some((s) => isAllow(s) && everything(s.Action) && everything(s.Resource));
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
