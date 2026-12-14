import { Module } from '@nestjs/common';
import { InventoryClientModule } from '../inventory-client/inventory-client.module';
import { InventoryStoreModule } from '../inventory-store/inventory-store.module';
import { EventApplierService } from './event-applier.service';
import { EventsWorker } from './events.worker';

/** worker process: applies queued events to the account model. */
@Module({
  imports: [InventoryClientModule, InventoryStoreModule],
  providers: [EventApplierService, EventsWorker],
  exports: [EventApplierService],
})
export class EventsModule {}
