import { Module } from '@nestjs/common';
import { ResourceStore } from './resource-store';

/** The account model: the only module that writes resources and relationships. */
@Module({ providers: [ResourceStore], exports: [ResourceStore] })
export class InventoryStoreModule {}
