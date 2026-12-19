/** 驗證離線介面的路徑、空物件、篩選與上傳欄位。 */
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import type { SourceType } from './import-staging.types';

export class ImportLedgerParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  ledgerId!: string;
}

export class ImportBatchParams extends ImportLedgerParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;
}

export class ImportDocumentParams extends ImportBatchParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  documentId!: string;
}

/** 沿用白名單驗證，空物件不接受任何欄位。 */
export class EmptyImportBody {}

export class ImportPagination {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 1000000, default: 1 })
  @IsOptional()
  @Matches(/^[1-9][0-9]{0,5}$|^1000000$/)
  page?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Matches(/^(?:[1-9][0-9]?|100)$/)
  limit?: string;
}

export class ImportFilteredPagination extends ImportPagination {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)
  status?: string;
}

export class ImportUploadBody {
  @ApiProperty({ enum: ['PDF', 'IMAGE', 'CSV', 'JSON'] })
  @IsIn(['PDF', 'IMAGE', 'CSV', 'JSON'])
  sourceType!: SourceType;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  documentId?: string;
}

export class ImportUploadForm extends ImportUploadBody {
  @ApiProperty({ type: 'string', format: 'binary' })
  file!: unknown;
}
