import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ApiAppModule } from './app-api.module';
import { NestPinoLogger, createLogger } from './common/logger';
import { APP_CONFIG, AppConfig } from './config/config';

async function bootstrap() {
  // rawBody: the webhook signature is computed over the exact bytes received.
  const app = await NestFactory.create(ApiAppModule, { rawBody: true, logger: new NestPinoLogger() });
  app.enableShutdownHooks();
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.BACKEND_PORT, '0.0.0.0');
  createLogger('bootstrap').info({ port: config.BACKEND_PORT }, 'api listening');
}

bootstrap().catch((err) => {
  createLogger('bootstrap').fatal({ err }, 'api failed to start');
  process.exit(1);
});
