/** 正式匯入的可組合入口。呼叫端提供已驗證的隔離暫存設定。 */
import { Module, type DynamicModule, type ModuleMetadata } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { openGrant } from '../claude-cli/upload-gate-client';
import type { Env } from '../config/env.validation';
import { ImportIntakeController } from './import-intake.controller';
import { IMPORT_INTAKE_OPTIONS, ImportIntakeService } from './import-intake.service';
import type { DocumentReviewOptions } from './import-document-review';
import { ImportRecognizerClient } from './import-recognizer-client';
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
  recognition?: Pick<DocumentReviewOptions, 'recognize' | 'recognizer' | 'dailyPageLimit'>;
  tableSuggestion?: Pick<DocumentReviewOptions, 'transport' | 'recognizer'>;
}

/** S5c4 與入帳模組須匯入同一個 register 回傳值。 */
@Module({})
export class ImportIntakeModule {
  static register(
    options: ImportIntakeOptions | Pick<ImportIntakeOptions, 'imports'>,
  ): DynamicModule {
    return {
      module: ImportIntakeModule,
      imports: options.imports,
      controllers: [ImportStagingController, ImportIntakeController],
      providers: [
        'staging' in options
          ? { provide: IMPORT_INTAKE_OPTIONS, useValue: options }
          : {
              provide: IMPORT_INTAKE_OPTIONS,
              inject: [ConfigService],
              useFactory: (config: ConfigService<Env, true>): ImportIntakeOptions => {
                const policy = config.get('importSettings', { infer: true });
                const recognizer = policy.recognizerSocket
                  ? new ImportRecognizerClient(policy.recognizerSocket, openGrant)
                  : undefined;
                return {
                  staging: { root: '', generation: '', ...policy.disk, clock: Date.now, policy },
                  recognition: recognizer && { recognizer, dailyPageLimit: policy.dailyPageLimit },
                  tableSuggestion: recognizer && { recognizer },
                };
              },
            },
        {
          provide: IMPORT_STAGING_OPTIONS,
          inject: [IMPORT_INTAKE_OPTIONS],
          useFactory: (intake: ImportIntakeOptions): StagingOptions => intake.staging,
        },
        ImportStagingService,
        ImportIntakeService,
      ],
      exports: [ImportStagingService],
    };
  }
}
