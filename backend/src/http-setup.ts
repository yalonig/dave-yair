import { NestExpressApplication } from '@nestjs/platform-express';

/**
 * How the api parses request bodies. Shared by main-api.ts and the HTTP tests,
 * so the tests run what production runs.
 *
 *  - limit 1 MB: a webhook carries one resource; 100 KB (the default) is too
 *    tight for large ones (long bucket policies, many tags), 1 MB is plenty and
 *    still bounds what one request can make us parse and validate;
 *  - inflate off: compressed bodies are refused (415). The simulator never
 *    compresses, and body-parser 1.x has a known denial-of-service bug in its
 *    decompression (GHSA-27r3-jxmh-p828) with no fix short of Express 5.
 *
 * With rawBody on, the exact bytes stay available for the signature check.
 */
export function configureHttp(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '1mb', inflate: false });
}
