import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { FindingsLogConsumer } from './modules/findings-log/findings-log.consumer';
import { QueueModule } from './queue/queue.module';

/** Consumes finding.opened / finding.resolved from the queue and logs them. */
@Module({
  imports: [ConfigModule, DbModule, QueueModule.forRoot({ maintenance: false })],
  providers: [FindingsLogConsumer],
})
export class FindingsLogAppModule {}
