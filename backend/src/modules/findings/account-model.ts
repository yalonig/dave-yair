import { Sql } from '../../db/db.service';
import { resourceType } from '../resource-types/registry';

export interface ModelResource {
  arn: string;
  id: string | null;
  type: string;
  region: string;
  tags: Record<string, string>;
  attributes: Record<string, unknown>;
}

export interface ModelEdge {
  from: string;
  kind: string;
  target: string;
}

export interface UnreadableSlice {
  type: string;
  region: string; // 'global' for global types
}

/**
 * A read-only snapshot of the account, as detectors see it: live resources,
 * the relationships between them, and the slices the latest scan could not
 * read. Built once per evaluation, inside one transaction, so every detector
 * sees the same consistent picture.
 */
export class AccountModel {
  private readonly byArn = new Map<string, ModelResource>();
  private readonly byRef = new Map<string, ModelResource>();
  private readonly byType = new Map<string, ModelResource[]>();
  private readonly outgoing = new Map<string, ModelEdge[]>();
  private readonly incoming = new Map<string, ModelEdge[]>();

  constructor(
    resources: ModelResource[],
    edges: ModelEdge[],
    readonly unreadable: UnreadableSlice[] = [],
  ) {
    for (const r of resources) {
      this.byArn.set(r.arn, r);
      this.byRef.set(r.arn, r);
      if (r.id) this.byRef.set(r.id, r);
      (this.byType.get(r.type) ?? this.byType.set(r.type, []).get(r.type)!).push(r);
    }
    for (const e of edges) {
      (this.outgoing.get(e.from) ?? this.outgoing.set(e.from, []).get(e.from)!).push(e);
      (this.incoming.get(e.target) ?? this.incoming.set(e.target, []).get(e.target)!).push(e);
    }
  }

  ofType(type: string): ModelResource[] {
    return this.byType.get(type) ?? [];
  }

  /** A resource by id or ARN, whichever an attribute holds. */
  find(ref: string | undefined | null): ModelResource | undefined {
    return ref ? this.byRef.get(ref) : undefined;
  }

  /** Targets of this resource's edges of one kind, as raw references (resolved or not). */
  refs(r: ModelResource, kind: string): string[] {
    return (this.outgoing.get(r.arn) ?? []).filter((e) => e.kind === kind).map((e) => e.target);
  }

  /** Resources this one points to with an edge of `kind` (unresolvable refs dropped). */
  related(r: ModelResource, kind: string): ModelResource[] {
    return this.refs(r, kind).flatMap((ref) => this.find(ref) ?? []);
  }

  /** Resources that point at this one with an edge of `kind` (by its id or its ARN). */
  referencing(r: ModelResource, kind: string): ModelResource[] {
    const edges = [...(this.incoming.get(r.arn) ?? []), ...(r.id ? this.incoming.get(r.id) ?? [] : [])];
    return edges.filter((e) => e.kind === kind).flatMap((e) => this.byArn.get(e.from) ?? []);
  }

  /** True if the latest scan could not read this resource's slice. */
  isUnreadable(r: ModelResource): boolean {
    const global = resourceType(r.type)?.scope === 'global';
    return this.unreadable.some((s) => s.type === r.type && (global || s.region === r.region));
  }

  get size(): number {
    return this.byArn.size;
  }
}

/** Loads the model: live resources, their edges, and what the latest finished scan could not read. */
export async function loadAccountModel(tx: Sql): Promise<AccountModel> {
  const resources = await tx.query<ModelResource>(
    `SELECT arn, resource_id AS id, resource_type AS type, region, tags, attributes FROM resources WHERE NOT deleted`,
  );
  const edges = await tx.query<ModelEdge>(
    `SELECT e.from_arn AS "from", e.kind, e.target_ref AS target
       FROM relationships e JOIN resources r ON r.arn = e.from_arn AND NOT r.deleted`,
  );
  const unreadable = await tx.query<UnreadableSlice>(
    `SELECT p.resource_type AS type, p.region
       FROM scan_job_parts p
      WHERE p.status IN ('denied', 'failed')
        AND p.scan_job_id = (SELECT id FROM scan_jobs WHERE status IN ('complete', 'partial') ORDER BY finished_at DESC LIMIT 1)`,
  );
  return new AccountModel(resources.rows, edges.rows, unreadable.rows);
}
