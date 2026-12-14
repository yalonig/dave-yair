import { Module } from '@nestjs/common';
import { DeadLetterWorker } from './dead-letter.worker';

@Module({ providers: [DeadLetterWorker] })
export class DeadLettersModule {}
