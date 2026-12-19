/** 正式匯入的可組合入口。呼叫端提供已驗證的隔離暫存設定。 */
import { Module, type DynamicModule, type ModuleMetadata } from '@nestjs/common';
import { ImportIntakeController } from './import-intake.controller';
import { IMPORT_INTAKE_OPTIONS, ImportIntakeService } from './import-intake.service';
import type { DocumentReviewOptions } from './import-document-review';
import { ImportStagingController } from './import-staging.controller';
import {
  IMPORT_STAGING_OPTIONS,
  ImportStagingService,
  type StagingOptions,
} from './import-staging.service';

export interface ImportIntakeOptions {
  /** 提供正式 PrismaService 與 JwtService。 */
  imports?: ModuleMetadata['imports'];
  staging: StagingOptions;
  recognition?: Required<
    Pick<DocumentReviewOptions, 'recognize' | 'dailyPageLimit' | 'disclosure'>
  >;
  tableSuggestion?: Required<Pick<DocumentReviewOptions, 'transport' | 'tableDisclosure'>>;
}

/** S5c4 與入帳模組須匯入同一個 register 回傳值。 */
@Module({})
export class ImportIntakeModule {
  static register(options: ImportIntakeOptions): DynamicModule {
    return {
      module: ImportIntakeModule,
      imports: options.imports,
      controllers: [ImportStagingController, ImportIntakeController],
      providers: [
        { provide: IMPORT_STAGING_OPTIONS, useValue: options.staging },
        { provide: IMPORT_INTAKE_OPTIONS, useValue: options },
        ImportStagingService,
        ImportIntakeService,
      ],
      exports: [ImportStagingService],
    };
  }
}
