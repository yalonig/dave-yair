import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerAppModule } from './app-worker.module';
import { NestPinoLogger, createLogger } from './common/logger';

async function bootstrap() {
  // No HTTP server: the worker only consumes queues.
  const app = await NestFactory.createApplicationContext(WorkerAppModule, { logger: new NestPinoLogger() });
  app.enableShutdownHooks();
  await app.init();
  createLogger('bootstrap').info('worker started');
}

bootstrap().catch((err) => {
  createLogger('bootstrap').fatal({ err }, 'worker failed to start');
  process.exit(1);
});
