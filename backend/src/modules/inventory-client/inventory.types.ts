import { z } from 'zod';

/**
 * Shapes returned by the inventory API, validated on the way in. Anything the
 * rest of the system relies on is checked here, once; `attributes` stays
 * open because each resource type has its own AWS-shaped fields.
 */
export const ResourceSchema = z.object({
  arn: z.string().startsWith('arn:'),
  id: z.string().min(1),
  type: z.string().min(1),
  region: z.string().min(1),
  accountId: z.string().regex(/^\d{12}$/),
  tags: z.record(z.string()).default({}),
  version: z.number().int().min(1),
  lastModified: z.string().datetime(),
  attributes: z.record(z.unknown()).default({}),
});
export type Resource = z.infer<typeof ResourceSchema>;

export const PageSchema = z.object({
  resources: z.array(ResourceSchema),
  nextCursor: z.string().min(1).nullable(),
});
export type Page = z.infer<typeof PageSchema>;

export const CatalogSchema = z.object({
  regions: z.array(z.string().min(1)).min(1),
  resourceTypes: z.array(z.object({ type: z.string().min(1), scope: z.enum(['global', 'regional']) })),
});
export type Catalog = z.infer<typeof CatalogSchema>;

/** One slice of a full scan. Global types have region null. */
export interface ScanSlice {
  type: string;
  region: string | null;
}
