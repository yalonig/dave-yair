import { Module } from '@nestjs/common';
import { FindingsService } from './findings.service';
import { FindingsWorker } from './findings.worker';

/** Detectors, the open/resolve engine, and its queue consumer. */
@Module({ providers: [FindingsService, FindingsWorker], exports: [FindingsService] })
export class FindingsModule {}
