import { Catalog, Page, Resource, ScanSlice } from './inventory.types';

/**
 * The only way the rest of the system talks to the inventory API. Scans,
 * event handling and tests depend on this interface, never on HTTP, so the
 * real client can be swapped for a fake.
 */
export interface InventoryClient {
  /** Regions and resource types the account offers. */
  catalog(): Promise<Catalog>;

  /** One page of a slice. `cursor` null = first page. */
  listPage(slice: ScanSlice, cursor: string | null): Promise<Page>;

  /** One resource, or null if it does not exist (404). */
  get(arn: string): Promise<Resource | null>;
}

export const INVENTORY_CLIENT = Symbol('INVENTORY_CLIENT');
