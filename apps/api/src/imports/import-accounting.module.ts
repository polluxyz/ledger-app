/** 組合正式匯入帳務端點，由呼叫端提供唯一的暫存模組。 */
import { Module, type DynamicModule, type Type } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LedgersModule } from '../ledgers/ledgers.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import {
  ImportAccountingBatchController,
  ImportAccountingLedgerController,
} from './import-accounting.controller';
import { ImportAccountingService } from './import-accounting.service';
import { ImportHistoryService } from './import-history.service';
import { ImportPostingService, type ImportPostingOptions } from './import-posting.service';
import { ImportStagingService } from './import-staging.service';
import { ImportUndoService } from './import-undo.service';

/** 暫存模組須匯出 ImportStagingService。審核與入帳使用相同的時鐘和提案設定。 */
@Module({
  imports: [PrismaModule, AuthModule, LedgersModule],
  controllers: [ImportAccountingBatchController, ImportAccountingLedgerController],
  providers: [ImportAccountingService],
})
export class ImportAccountingModule {
  static register(
    stagingModule: DynamicModule | Type,
    options: Pick<ImportPostingOptions, 'clock' | 'hints'> = {},
  ): DynamicModule {
    return {
      module: ImportAccountingModule,
      imports: [stagingModule],
      providers: [
        {
          provide: ImportPostingService,
          inject: [PrismaService, ImportStagingService],
          useFactory: (prisma: PrismaService, staging: ImportStagingService) =>
            new ImportPostingService(prisma, staging, options),
        },
        {
          provide: ImportHistoryService,
          inject: [PrismaService],
          useFactory: (prisma: PrismaService) => new ImportHistoryService(prisma),
        },
        {
          provide: ImportUndoService,
          inject: [PrismaService],
          useFactory: (prisma: PrismaService) => new ImportUndoService(prisma),
        },
      ],
    };
  }
}
