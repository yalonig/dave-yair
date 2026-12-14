import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthController } from './modules/health/health.controller';
import { MetricsController } from './modules/health/metrics.controller';
import { EventsIntakeModule } from './modules/events/events-intake.module';
import { QueueModule } from './queue/queue.module';

/** The webhook receiver process: verify, dedupe, enqueue, answer fast. Nothing else. */
@Module({
  imports: [ConfigModule, DbModule, QueueModule.forRoot({ maintenance: false }), EventsIntakeModule],
  controllers: [HealthController, MetricsController],
})
export class ApiAppModule {}
