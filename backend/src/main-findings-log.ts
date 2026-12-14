import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FindingsLogAppModule } from './app-findings-log.module';
import { NestPinoLogger, createLogger } from './common/logger';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(FindingsLogAppModule, { logger: new NestPinoLogger() });
  app.enableShutdownHooks();
  await app.init();
  createLogger('bootstrap').info('findings-log started');
}

bootstrap().catch((err) => {
  createLogger('bootstrap').fatal({ err }, 'findings-log failed to start');
  process.exit(1);
});
