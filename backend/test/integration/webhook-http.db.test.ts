import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { gzipSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APP_CONFIG, AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { EventIntakeService } from '../../src/modules/events/event-intake.service';
import { WebhookController } from '../../src/modules/events/webhook.controller';
import { configureHttp } from '../../src/http-setup';
import { signWebhook } from '../../src/modules/events/webhook-signature';
import { Q } from '../../src/queue/queues';
import { RecordingQueue } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

const SECRET = 'test-secret';

/**
 * The webhook endpoint over real HTTP, as the simulator calls it: the signature
 * is checked over the exact raw bytes, and every answer has its status code.
 */
describe.skipIf(!testDbUrl)('POST /webhooks/inventory over HTTP (real Postgres)', () => {
  let pool: Pool;
  let db: DbService;
  let app: NestExpressApplication;
  let url: string;
  const queue = new RecordingQueue();

  beforeAll(async () => {
    pool = await freshTestDb();
    db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
    const config = { SIM_WEBHOOK_SECRET: SECRET, WEBHOOK_TOLERANCE_SECONDS: 300 } as AppConfig;
    // Just the receiver, wired as in the api process, minus the real queue.
    class TestModule {}
    Module({
      controllers: [WebhookController],
      providers: [
        { provide: EventIntakeService, useValue: new EventIntakeService(db, queue) },
        { provide: APP_CONFIG, useValue: config },
      ],
    })(TestModule);
    app = await NestFactory.create<NestExpressApplication>(TestModule, { rawBody: true, logger: false, abortOnError: false });
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/webhooks/inventory`;
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE received_events');
    queue.take(Q.inventoryEvent);
  });
  afterAll(async () => {
    await app?.close();
    await db?.onModuleDestroy();
    await pool?.end();
  });

  let n = 0;
  const event = (extra: object = {}) => ({
    eventId: `evt_http_${++n}`, type: 'resource.deleted', occurredAt: new Date().toISOString(),
    arn: 'arn:aws:ec2:us-east-1:123456789012:instance/i-1', resourceType: 'ec2:instance', region: 'us-east-1',
    accountId: '123456789012', version: 2, ...extra,
  });
  /** Sends `body` exactly as given (a string is sent byte for byte), signed unless told otherwise. */
  async function post(body: string, opts: { eventId?: string; ts?: number; signature?: string; secret?: string } = {}) {
    const ts = opts.ts ?? Math.floor(Date.now() / 1000);
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sim-event-id': opts.eventId ?? (JSON.parse(body).eventId as string),
        'x-sim-timestamp': String(ts),
        'x-sim-signature': opts.signature ?? signWebhook(opts.secret ?? SECRET, ts, body),
      },
      body,
    });
  }

  it('202 for a new event, recorded and queued; 200 for a redelivery, counted, not queued again', async () => {
    const body = JSON.stringify(event());
    const first = await post(body);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ status: 'queued' });
    const again = await post(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: 'duplicate' });
    expect(queue.take(Q.inventoryEvent)).toHaveLength(1);
    expect((await pool.query('SELECT deliveries FROM received_events')).rows).toEqual([{ deliveries: 2 }]);
  });

  it('the signature covers the raw bytes: the same JSON re-serialised differently is rejected (401)', async () => {
    const e = event();
    const signed = JSON.stringify(e);
    const ts = Math.floor(Date.now() / 1000);
    const res = await post(JSON.stringify(e, null, 2), { ts, signature: signWebhook(SECRET, ts, signed) });
    expect(res.status).toBe(401);
  });

  it('401 for a wrong key, a tampered body, a missing signature or a stale timestamp; nothing is recorded', async () => {
    const body = JSON.stringify(event());
    expect((await post(body, { secret: 'not-the-secret' })).status).toBe(401);
    const ts = Math.floor(Date.now() / 1000);
    expect((await post(body.replace('"version":2', '"version":9'), { ts, signature: signWebhook(SECRET, ts, body) })).status).toBe(401);
    expect((await post(body, { signature: '' })).status).toBe(401);
    expect((await post(body, { ts: Math.floor(Date.now() / 1000) - 301 })).status).toBe(401);
    expect((await pool.query('SELECT count(*)::int AS n FROM received_events')).rows[0].n).toBe(0);
    expect(queue.take(Q.inventoryEvent)).toHaveLength(0);
  });

  it('400 for a signed body that is not JSON, not a valid event, or whose id disagrees with the header', async () => {
    expect((await post('not json', { eventId: 'x' })).status).toBe(400);
    expect((await post(JSON.stringify(event({ version: 'two' })))).status).toBe(400);
    expect((await post(JSON.stringify(event()), { eventId: 'evt_other' })).status).toBe(400);
    expect((await pool.query('SELECT count(*)::int AS n FROM received_events')).rows[0].n).toBe(0);
  });

  it('REVIEW: a large event (a resource of ~300 KB) is accepted; over 1 MB is refused (413)', async () => {
    const big = (bytes: number) => event({ type: 'resource.updated', resource: {
      arn: 'arn:aws:ec2:us-east-1:123456789012:instance/i-1', id: 'i-1', type: 'ec2:instance', region: 'us-east-1',
      accountId: '123456789012', tags: {}, version: 2, lastModified: new Date().toISOString(), attributes: { Blob: 'x'.repeat(bytes) } } });
    expect((await post(JSON.stringify(big(300_000)))).status).toBe(202);
    expect((await post(JSON.stringify(big(1_100_000)))).status).toBe(413);
  });

  it('a compressed body is refused (415), whatever its signature', async () => {
    const body = JSON.stringify(event());
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-sim-event-id': JSON.parse(body).eventId,
        'x-sim-timestamp': String(ts), 'x-sim-signature': signWebhook(SECRET, ts, body) },
      body: gzipSync(body),
    });
    expect(res.status).toBe(415);
  });

  it('answers well inside the 2 s the sender allows', async () => {
    const started = Date.now();
    expect((await post(JSON.stringify(event()))).status).toBe(202);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
