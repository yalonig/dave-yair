import { Controller, HttpCode, HttpException, HttpStatus, Inject, Post, RawBodyRequest, Req } from '@nestjs/common';
import { Request } from 'express';
import { createLogger } from '../../common/logger';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { InventoryEventSchema } from './event.types';
import { EventIntakeService } from './event-intake.service';
import { verifyWebhookSignature } from './webhook-signature';

const log = createLogger('webhook');

/**
 * POST /webhooks/inventory. Must answer within 2 seconds, so it only:
 * verifies the signature, validates the envelope, records the event id and
 * enqueues the work (one small transaction). Applying the event is the
 * worker's job.
 *
 *   401  signature missing, wrong, or timestamp too old (nothing recorded)
 *   400  signed but not a valid event (the sender will retry, then give up)
 *   202  queued
 *   200  duplicate delivery of an event we already have
 */
@Controller('webhooks')
export class WebhookController {
  constructor(
    @Inject(EventIntakeService) private readonly intake: EventIntakeService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('inventory')
  @HttpCode(HttpStatus.ACCEPTED)
  async receive(@Req() req: RawBodyRequest<Request>) {
    const headerEventId = req.header('x-sim-event-id');
    const rawBody = req.rawBody ?? Buffer.alloc(0);
    const check = verifyWebhookSignature({
      secret: this.config.SIM_WEBHOOK_SECRET,
      rawBody,
      timestampHeader: req.header('x-sim-timestamp'),
      signatureHeader: req.header('x-sim-signature'),
      nowSeconds: Math.floor(Date.now() / 1000),
      toleranceSeconds: this.config.WEBHOOK_TOLERANCE_SECONDS,
    });
    if (!check.ok) {
      log.warn({ eventId: headerEventId, reason: check.reason }, 'webhook rejected: signature check failed');
      throw new HttpException({ error: 'invalid signature', reason: check.reason }, HttpStatus.UNAUTHORIZED);
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      log.error({ eventId: headerEventId }, 'webhook rejected: body is not JSON');
      throw new HttpException({ error: 'body is not JSON' }, HttpStatus.BAD_REQUEST);
    }
    const parsed = InventoryEventSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log.error({ eventId: headerEventId, field: issue.path.join('.'), problem: issue.message }, 'webhook rejected: not a valid event');
      throw new HttpException({ error: 'invalid event', field: issue.path.join('.') }, HttpStatus.BAD_REQUEST);
    }
    if (headerEventId && headerEventId !== parsed.data.eventId) {
      log.error({ headerEventId, bodyEventId: parsed.data.eventId }, 'webhook rejected: event id header and body disagree');
      throw new HttpException({ error: 'event id mismatch' }, HttpStatus.BAD_REQUEST);
    }

    const result = await this.intake.accept(parsed.data);
    if (result === 'duplicate') {
      req.res?.status(HttpStatus.OK);
    }
    return { status: result };
  }
}
