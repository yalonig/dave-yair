import { InventoryClient } from './inventory-client';
import { InvalidCursorError } from './inventory.errors';
import { Page, ScanSlice } from './inventory.types';

export interface ListSliceHooks {
  /** Called when the listing starts over after an InvalidCursor. */
  onRestart?: (restart: number, err: InvalidCursorError) => void;
}

/**
 * Walks one (type, region) slice page by page, following nextCursor until null.
 *
 * If the API rejects a cursor, the listing starts over from the first page:
 * pages already yielded are yielded again, which is safe because every write
 * downstream is version-guarded. A second rejection in a row means something
 * is genuinely wrong, so it is raised and the slice fails.
 */
export async function* listSlice(
  client: InventoryClient,
  slice: ScanSlice,
  hooks: ListSliceHooks = {},
  maxRestarts = 1,
): AsyncGenerator<Page> {
  let restarts = 0;
  let cursor: string | null = null;
  for (;;) {
    let page: Page;
    try {
      page = await client.listPage(slice, cursor);
    } catch (err) {
      if (err instanceof InvalidCursorError && cursor !== null && restarts < maxRestarts) {
        restarts++;
        hooks.onRestart?.(restarts, err);
        cursor = null;
        continue;
      }
      throw err;
    }
    yield page;
    if (page.nextCursor === null) return;
    cursor = page.nextCursor;
  }
}
