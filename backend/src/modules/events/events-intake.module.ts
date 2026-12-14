import { Module } from '@nestjs/common';
import { EventIntakeService } from './event-intake.service';
import { WebhookController } from './webhook.controller';

/** api process: receives webhooks, verifies, records, enqueues. */
@Module({ controllers: [WebhookController], providers: [EventIntakeService] })
export class EventsIntakeModule {}
