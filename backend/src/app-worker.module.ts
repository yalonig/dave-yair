import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { DeadLettersModule } from './modules/dead-letters/dead-letters.module';
import { DiscoveryModule } from './modules/discovery/discovery.module';
import { EventsModule } from './modules/events/events.module';
import { FindingsModule } from './modules/findings/findings.module';
import { QueueModule } from './queue/queue.module';

/**
 * The worker process: scans, event application, reconciliation, findings.
 * Feature modules are added here phase by phase.
 */
@Module({
  imports: [ConfigModule, DbModule, QueueModule.forRoot({ maintenance: true }), DiscoveryModule, EventsModule, FindingsModule, DeadLettersModule],
})
export class WorkerAppModule {}
