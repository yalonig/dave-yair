import { Global, Module, OnModuleInit } from '@nestjs/common';
import { DbService } from './db.service';
import { runMigrations } from './migrate';

@Global()
@Module({ providers: [DbService], exports: [DbService] })
export class DbModule implements OnModuleInit {
  constructor(private readonly db: DbService) {}

  /** Every process migrates on boot; the advisory lock makes that safe. */
  async onModuleInit() {
    await runMigrations(this.db.pool);
  }
}
