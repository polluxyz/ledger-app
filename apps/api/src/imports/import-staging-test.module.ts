/** 只由離線測試建立的匯入模組，不接入一般啟動。 */
import { Module, type DynamicModule } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerAccessGuard } from '../ledgers/guards/ledger-access.guard';
import { ImportStagingController } from './import-staging.controller';
import { ImportStagingUploadInterceptor } from './import-staging-upload.interceptor';
import { IMPORT_STAGING_OPTIONS, ImportStagingService } from './import-staging.service';
import type { StagingCapacity } from './import-staging.types';
import { ImportDesktopTestController } from './import-desktop-test.controller';
import {
  DESKTOP_TEST_OPTIONS,
  ImportDesktopTestService,
  type DesktopTestOptions,
} from './import-desktop-test.service';

type MembershipLookup = {
  ledgerMember: {
    findUnique: (input: {
      where: { ledgerId_userId: { ledgerId: string; userId: string } };
    }) => unknown;
  };
  ledger: { findUnique: () => unknown };
};

/** 注入虛構成員來源與測試時鐘，沿用既有驗權程式。 */
@Module({})
export class ImportStagingTestModule {
  static register(
    root: string,
    clock: () => number,
    membership: MembershipLookup,
    generation: string,
    capacity?: StagingCapacity,
    desktop?: DesktopTestOptions,
  ): DynamicModule {
    if (process.env.NODE_ENV === 'production') throw new Error('匯入桌機測試不能在正式環境啟用');
    return {
      module: ImportStagingTestModule,
      controllers: [ImportStagingController, ...(desktop ? [ImportDesktopTestController] : [])],
      providers: [
        { provide: PrismaService, useValue: membership },
        { provide: IMPORT_STAGING_OPTIONS, useValue: { root, clock, generation, capacity } },
        LedgerAccessGuard,
        ImportStagingUploadInterceptor,
        ImportStagingService,
        ...(desktop
          ? [{ provide: DESKTOP_TEST_OPTIONS, useValue: desktop }, ImportDesktopTestService]
          : []),
      ],
      exports: [ImportStagingService],
    };
  }
}
