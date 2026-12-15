import { ScanSlice } from '../inventory-client/inventory.types';
import { ResourceTypeDefinition } from '../resource-types/resource-type';

/**
 * Decides what a full scan reads: every type we support in every region we
 * scan, global types once. Uses only what the API documents: the type list is
 * our registry and the regions come from config (INVENTORY_REGIONS), so adding
 * a type or a region is one change in one place. A type an account does not
 * offer is marked optional in the registry and skipped when the API rejects it.
 */
export function planScan(registry: ReadonlyMap<string, ResourceTypeDefinition>, regions: string[]): ScanSlice[] {
  return [...registry.values()].flatMap((def): ScanSlice[] =>
    def.scope === 'global' ? [{ type: def.type, region: null }] : regions.map((region) => ({ type: def.type, region })),
  );
}

export function sliceLabel(slice: ScanSlice): string {
  return `${slice.type}/${slice.region ?? 'global'}`;
}
