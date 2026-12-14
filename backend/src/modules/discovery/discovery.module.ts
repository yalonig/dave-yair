import { Module } from '@nestjs/common';
import { InventoryClientModule } from '../inventory-client/inventory-client.module';
import { InventoryStoreModule } from '../inventory-store/inventory-store.module';
import { Reconciler } from './reconciler';
import { ScanService } from './scan.service';
import { ScanWorker } from './scan.worker';

/** Full scans: planning, running parts in parallel, closing scans, scheduling rescans. */
@Module({
  imports: [InventoryClientModule, InventoryStoreModule],
  providers: [ScanService, ScanWorker, Reconciler],
  exports: [ScanService],
})
export class DiscoveryModule {}
