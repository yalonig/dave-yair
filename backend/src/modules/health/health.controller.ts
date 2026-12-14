import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { DbService } from '../../db/db.service';

@Controller()
export class HealthController {
  constructor(private readonly db: DbService) {}

  /** Liveness: the process is up. */
  @Get('healthz')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: the process can reach Postgres (and therefore the queue). */
  @Get('readyz')
  async ready() {
    try {
      await this.db.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      throw new HttpException({ status: 'not ready' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
  }
}
