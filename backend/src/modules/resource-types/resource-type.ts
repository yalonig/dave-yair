/**
 * Everything the system needs to know about one resource type.
 * Adding a type = adding one of these to the registry; nothing else changes:
 * scans pick it up from the registry, events for it are applied the same way,
 * and its relationships feed the findings.
 */
export interface ResourceTypeDefinition {
  /** API type name, e.g. 'ec2:instance'. */
  type: string;
  /** Global types are listed once, without a region. */
  scope: 'global' | 'regional';
  /**
   * Not offered by every account (the API rejects the type with a 400 where it
   * is not). A scan then records the slice as `not-offered`: skipped, without
   * making the scan partial, and nothing of the type is deleted by absence.
   * Leave unset for types every account has: a 400 for those is a real failure.
   */
  optional?: boolean;
  /** Links to other resources, read from the AWS-shaped attributes. */
  relationships(attributes: Attributes): Relationship[];
}

export type Attributes = Record<string, unknown>;

export interface Relationship {
  /** What the link means, from this resource's point of view: 'in-subnet', 'uses-role', ... */
  kind: string;
  /** The target's id or ARN, exactly as the attribute holds it. */
  target: string;
}

// ---------- safe readers for untyped AWS attributes ------------------------

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Builds relationships, skipping missing targets and duplicates. */
export function links(...pairs: [kind: string, target: unknown][]): Relationship[] {
  const seen = new Set<string>();
  const out: Relationship[] = [];
  for (const [kind, target] of pairs) {
    const t = str(target);
    if (!t || seen.has(`${kind}|${t}`)) continue;
    seen.add(`${kind}|${t}`);
    out.push({ kind, target: t });
  }
  return out;
}

/** links() for a list of targets of one kind. */
export function each(kind: string, targets: unknown[]): [string, unknown][] {
  return targets.map((t) => [kind, t]);
}
