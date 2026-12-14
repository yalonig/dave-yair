import { Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { HttpInventoryClient } from './http-inventory-client';
import { INVENTORY_CLIENT } from './inventory-client';
import { RequestLimiter } from './request-limiter';

/**
 * Provides INVENTORY_CLIENT. One limiter per process, shared by every caller,
 * so the request budget holds across concurrent scan parts and event fetches.
 */
@Module({
  providers: [
    {
      provide: INVENTORY_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new HttpInventoryClient(
          {
            baseUrl: config.INVENTORY_API_URL.replace(/\/+$/, ''),
            pageSize: config.INVENTORY_PAGE_SIZE,
            timeoutMs: config.INVENTORY_TIMEOUT_MS,
            maxAttempts: config.INVENTORY_MAX_ATTEMPTS,
          },
          { limiter: new RequestLimiter(config.INVENTORY_CONCURRENCY, config.INVENTORY_RPS) },
        ),
    },
  ],
  exports: [INVENTORY_CLIENT],
})
export class InventoryClientModule {}
