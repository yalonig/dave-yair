import { Catalog, ScanSlice } from '../inventory-client/inventory.types';
import { ResourceTypeDefinition } from '../resource-types/resource-type';

export interface ScanPlan {
  slices: ScanSlice[];
  source: 'catalog' | 'registry-fallback';
  /** Types the account offers that we have no definition for: skipped, and reported. */
  unsupportedTypes: string[];
}

/**
 * Decides what a full scan reads: every type in every region, global types once.
 *
 * With a catalog, a scan covers the types the account offers AND we support.
 * Without one (the call failed), it falls back to every type we support in the
 * configured regions; a type the account does not offer then fails its slice,
 * which makes the scan partial: safe (nothing is deleted from it), and visible.
 */
export function planScan(
  registry: ReadonlyMap<string, ResourceTypeDefinition>,
  catalog: Catalog | null,
  fallbackRegions: string[],
): ScanPlan {
  const slicesFor = (def: ResourceTypeDefinition, regions: string[]): ScanSlice[] =>
    def.scope === 'global' ? [{ type: def.type, region: null }] : regions.map((region) => ({ type: def.type, region }));

  if (!catalog) {
    return {
      slices: [...registry.values()].flatMap((def) => slicesFor(def, fallbackRegions)),
      source: 'registry-fallback',
      unsupportedTypes: [],
    };
  }

  const slices: ScanSlice[] = [];
  const unsupportedTypes: string[] = [];
  for (const offered of catalog.resourceTypes) {
    const def = registry.get(offered.type);
    if (!def) {
      unsupportedTypes.push(offered.type);
      continue;
    }
    // Trust our definition of scope over the catalog's: it decides how we call the API.
    slices.push(...slicesFor(def, catalog.regions));
  }
  return { slices, source: 'catalog', unsupportedTypes };
}

export function sliceLabel(slice: ScanSlice): string {
  return `${slice.type}/${slice.region ?? 'global'}`;
}
