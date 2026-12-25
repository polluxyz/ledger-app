/** 驗證正式匯入的路徑、審核版本與確認範圍。 */
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsObject,
  IsUUID,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { PostingCommand } from './import-posting.service';
import type { ReviewFilter, ReviewVersion } from './import-review-session.types';
import { ImportBatchParams, ImportLedgerParams } from './import-staging.dto';
import type { ImportUndoService } from './import-undo.service';

export const importReviewFilters: readonly ReviewFilter[] = [
  'ALL',
  'READY',
  'NEEDS_DATA',
  'DUPLICATE',
  'NEEDS_MATCH',
  'RECONCILIATION_ISSUE',
  'SKIPPED',
  'POSTED',
  'UNDONE',
];
export const importDigestPattern = '^[a-f0-9]{64}$';
const digest = new RegExp(importDigestPattern);
const maxGroups = 2000;

export class ImportAccountingConfirmationParams extends ImportBatchParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  confirmationId!: string;
}

export class ImportAccountingUndoParams extends ImportBatchParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  undoId!: string;
}

export class ImportAccountingSourceParams extends ImportLedgerParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  transactionId!: string;
}

export class ImportAccountingReviewDto implements ReviewVersion {
  @ApiProperty({ enum: importReviewFilters })
  @IsIn(importReviewFilters)
  filter!: ReviewFilter;

  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsUUID()
  documentId?: string;

  @ApiProperty({ pattern: importDigestPattern })
  @Matches(digest)
  version!: string;
}

class ImportAccountingConfirmedDto {
  @ApiProperty({ type: Boolean, enum: [true] })
  @Equals(true)
  confirmed!: true;

  @ApiProperty({ pattern: importDigestPattern })
  @Matches(digest)
  previewId!: string;
}

export class ImportAccountingPostDto
  extends ImportAccountingConfirmedDto
  implements Omit<PostingCommand, 'key'>
{
  @ApiProperty({ type: ImportAccountingReviewDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ImportAccountingReviewDto)
  review!: ImportAccountingReviewDto;

  @ApiProperty({
    type: 'array',
    items: { type: 'string', pattern: importDigestPattern },
    minItems: 1,
    maxItems: maxGroups,
    uniqueItems: true,
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(maxGroups)
  @ArrayUnique()
  @Matches(digest, { each: true })
  groupIds!: string[];

  @ApiPropertyOptional({ type: Boolean })
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsBoolean()
  resume?: boolean;
}

export class ImportAccountingUndoPreviewDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  confirmationId!: string;

  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', pattern: importDigestPattern },
    minItems: 1,
    maxItems: maxGroups,
    uniqueItems: true,
  })
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(maxGroups)
  @ArrayUnique()
  @Matches(digest, { each: true })
  groupIds?: string[];
}

class ImportAccountingUndoGroupDto {
  @ApiProperty({ pattern: importDigestPattern })
  @Matches(digest)
  groupId!: string;

  @ApiProperty({ pattern: importDigestPattern })
  @Matches(digest)
  version!: string;

  @ApiProperty({ type: Boolean })
  @IsBoolean()
  eligible!: boolean;
}

type UndoCommand = Parameters<ImportUndoService['execute']>[2];

export class ImportAccountingUndoDto
  extends ImportAccountingConfirmedDto
  implements Omit<UndoCommand, 'key'>
{
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  confirmationId!: string;

  @ApiProperty({ type: [ImportAccountingUndoGroupDto], minItems: 1, maxItems: maxGroups })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(maxGroups)
  @ArrayUnique((group: ImportAccountingUndoGroupDto | null) => group?.groupId)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ImportAccountingUndoGroupDto)
  groups!: ImportAccountingUndoGroupDto[];
}
