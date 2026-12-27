/** 正式匯入請求只接受已定義的欄位。不同路由各自限制操作種類。 */
import { ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';
import {
  ACCOUNT_TYPES,
  INSTITUTION_IDS,
  CATEGORY_NAME_MAX_LENGTH,
  type AccountType,
  type InstitutionId,
} from '@ledger/shared';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  desktopFilters,
  compatibleTypeFields,
  receiptAdjustmentKinds,
  receiptModes,
  receiptDatePattern,
  type ReceiptDetailsAction,
  type ColumnFields,
  type CorrectRowAction,
  type DraftFields,
  type ReceiptAction,
  type ReviewViewScope,
  type SetTypeAction,
} from './import-review-view.types';
import { parsePostingDay } from './import-posting-plan';
import { editableTransactionKinds, transactionFlows } from './import-reconciliation.types';

const viewVersion = /^[a-f0-9]{64}$/;
const rowId = /^[0-9a-f-]{36}:[1-9]\d*$/i;
const decimal = /^(?:\d{1,15}(?:\.\d{1,6})?)?$/;
const receiptAmount = /^\d{1,15}(?:\.\d{1,6})?$/;
const optional = () => ValidateIf((_object, value: unknown) => value !== undefined);
export const reviewTransactionKinds = [...editableTransactionKinds, 'TRANSFER'] as const;

export class ReviewQueryDto {
  @ApiPropertyOptional({ enum: desktopFilters, default: 'all' })
  @optional()
  @IsIn(desktopFilters)
  filter?: ReviewViewScope['filter'];

  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @IsUUID()
  documentId?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 1000000, default: 1 })
  @optional()
  @Matches(/^[1-9]\d{0,5}$|^1000000$/)
  page?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'] })
  @optional()
  @IsIn(['true', 'false'])
  resume?: 'true' | 'false';
}

export class MatchingQueryDto extends ReviewQueryDto {
  @ApiProperty({ pattern: viewVersion.source })
  @Matches(viewVersion)
  version!: string;
}

export class ReviewScopeDto implements ReviewViewScope {
  @ApiProperty({ enum: desktopFilters })
  @IsIn(desktopFilters)
  filter!: ReviewViewScope['filter'];

  @ApiProperty({ description: 'Empty across all documents, otherwise a document UUID' })
  @IsString()
  @ValidateIf((_object, value: unknown) => value !== '')
  @IsUUID()
  documentId!: string;

  @ApiProperty({ minimum: 1, maximum: 1000000 })
  @IsInt()
  @Min(1)
  @Max(1000000)
  page!: number;
}

class ReviewMutationDto {
  @ApiProperty({ type: ReviewScopeDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ReviewScopeDto)
  scope!: ReviewScopeDto;

  @ApiProperty({ pattern: viewVersion.source })
  @Matches(viewVersion)
  version!: string;
}

export class EditFieldsDto implements DraftFields {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MaxLength(200)
  title!: string;

  @ApiProperty({ description: 'Calendar date (YYYY-MM-DD), or an empty value' })
  @ValidateIf((_object, value: unknown) => value !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  date!: string;

  @ApiProperty({ pattern: decimal.source })
  @Matches(decimal)
  amount!: string;

  @ApiProperty({ enum: ['支出', '收入', '轉帳'] })
  @IsIn(['支出', '收入', '轉帳'])
  direction!: DraftFields['direction'];

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MaxLength(200)
  account!: string;

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MaxLength(200)
  category!: string;

  @ApiProperty()
  @IsBoolean()
  keepDuplicate!: boolean;

  @ApiPropertyOptional({ pattern: decimal.source })
  @optional()
  @Matches(decimal)
  settlement?: string;

  @ApiPropertyOptional()
  @optional()
  @Matches(/^(?:-?\d{1,15}(?:\.\d{1,6})?)?$/)
  statementTotal?: string;

  @ApiPropertyOptional({ maxLength: 200 })
  @optional()
  @IsString()
  @MaxLength(200)
  statementReason?: string;
}

class RowTargetDto {
  @ApiProperty({ pattern: rowId.source })
  @Matches(rowId)
  id!: string;
}

class UnknownActionDto {
  @IsIn([])
  kind!: never;
}

export class EditActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['edit'] })
  @IsIn(['edit'])
  kind!: 'edit';

  @ApiProperty({ type: EditFieldsDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => EditFieldsDto)
  fields!: EditFieldsDto;
}

/** 轉帳可指定另一個帳戶，其餘種類可指定分類。 */
export class SetTypeActionDto extends RowTargetDto implements SetTypeAction {
  @ApiProperty({ enum: ['setType'] })
  @IsIn(['setType'])
  kind!: 'setType';

  @ApiProperty({ enum: reviewTransactionKinds })
  @IsIn(reviewTransactionKinds)
  @ValidateBy({
    name: 'compatibleTypeFields',
    validator: {
      validate: (_value: unknown, args) =>
        args?.object instanceof SetTypeActionDto && compatibleTypeFields(args.object),
      defaultMessage: () => '交易種類、流向、分類或另一個帳戶不相符',
    },
  })
  type!: SetTypeAction['type'];

  @ApiProperty({ enum: transactionFlows })
  @IsIn(transactionFlows)
  flow!: SetTypeAction['flow'];

  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @IsUUID()
  transferAccountId?: string;
}

export class SkipActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['skip'] })
  @IsIn(['skip'])
  kind!: 'skip';

  @ApiProperty()
  @IsBoolean()
  skipped!: boolean;

  @ApiPropertyOptional({ format: 'uuid', description: '同批已入帳的重複交易' })
  @optional()
  @IsUUID()
  existingId?: string;
}

export class PairTransferActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['pairTransfer'] })
  @IsIn(['pairTransfer'])
  kind!: 'pairTransfer';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  otherDraftId!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @IsUUID()
  existingId?: string;
}

export class LinkTransferActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['linkTransfer'] })
  @IsIn(['linkTransfer'])
  kind!: 'linkTransfer';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  existingId!: string;
}

export class UnlinkTransferActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['unlinkTransfer'] })
  @IsIn(['unlinkTransfer'])
  kind!: 'unlinkTransfer';
}

export const transferActionModels = [
  PairTransferActionDto,
  LinkTransferActionDto,
  UnlinkTransferActionDto,
];

export class ReviewActionDto extends RowTargetDto {
  @ApiProperty({ enum: ['reviewIndividually'] })
  @IsIn(['reviewIndividually'])
  kind!: 'reviewIndividually';
}

export class ReceiptItemDto extends RowTargetDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  @ValidateIf((_object, value: unknown) => value !== null)
  @IsUUID()
  categoryId!: string | null;
}

export class ReceiptAdjustmentDto extends RowTargetDto {
  @ApiProperty({ type: String, pattern: rowId.source, nullable: true })
  @ValidateIf((_object, value: unknown) => value !== null)
  @Matches(rowId)
  itemId!: string | null;

  @ApiProperty({ enum: receiptAdjustmentKinds })
  @IsIn(receiptAdjustmentKinds)
  kind!: ReceiptAction['adjustments'][number]['kind'];
}

/** 切換收據記法時，只接受來源、分類與調整歸屬。 */
export class ReceiptActionDto implements ReceiptAction {
  @ApiProperty({ enum: ['receipt'] })
  @IsIn(['receipt'])
  kind!: 'receipt';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;

  @ApiProperty({ enum: receiptModes })
  @IsIn(receiptModes)
  mode!: ReceiptAction['mode'];

  @ApiProperty({ pattern: rowId.source })
  @Matches(rowId)
  paid!: string;

  @ApiProperty({ type: [ReceiptItemDto], maxItems: 2000 })
  @IsArray()
  @ArrayMaxSize(2000)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ReceiptItemDto)
  items!: ReceiptItemDto[];

  @ApiProperty({ type: [ReceiptAdjustmentDto], maxItems: 2000 })
  @IsArray()
  @ArrayMaxSize(2000)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ReceiptAdjustmentDto)
  adjustments!: ReceiptAdjustmentDto[];
}

/** 補填只接受日期與店名，至少須提供其中一項。 */
export class ReceiptDetailsActionDto implements ReceiptDetailsAction {
  @ApiProperty({ enum: ['receiptDetails'] })
  @IsIn(['receiptDetails'])
  kind!: 'receiptDetails';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;

  @ApiPropertyOptional({ format: 'date', pattern: receiptDatePattern.source })
  @ValidateIf(
    (action: ReceiptDetailsAction, value: unknown) =>
      action.merchant === undefined || value !== undefined,
  )
  @ValidateBy({
    name: 'validReceiptDate',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && parsePostingDay(value) !== undefined,
      defaultMessage: () => '日期須為 0001 至 9999 年的有效日期',
    },
  })
  date?: string;

  @ApiPropertyOptional({ maxLength: 300 })
  @optional()
  @IsString()
  @MaxLength(300)
  merchant?: string;
}

export const receiptDetailsActionSchema = {
  allOf: [
    { $ref: getSchemaPath(ReceiptDetailsActionDto) },
    {
      type: 'object' as const,
      properties: { kind: {}, id: {}, date: {}, merchant: {} },
      additionalProperties: false,
      anyOf: [{ required: ['date'] }, { required: ['merchant'] }],
    },
  ],
};

/** 單項更正須提供能回查的原因。 */
export class CorrectRowActionDto implements CorrectRowAction {
  @ApiProperty({ enum: ['correctRow'] })
  @IsIn(['correctRow'])
  kind!: 'correctRow';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;

  @ApiProperty({ pattern: rowId.source })
  @Matches(rowId)
  itemId!: string;

  @ApiProperty({ pattern: receiptAmount.source })
  @Matches(receiptAmount)
  amount!: string;

  @ApiProperty({ minLength: 1, maxLength: 300 })
  @Matches(/\S/u)
  @MaxLength(300)
  reason!: string;
}

const decisionActions = [
  EditActionDto,
  SetTypeActionDto,
  SkipActionDto,
  ReviewActionDto,
  ReceiptActionDto,
  CorrectRowActionDto,
  ...transferActionModels,
];

export class DecisionDto extends ReviewMutationDto {
  @ApiProperty({
    oneOf: [
      ...decisionActions.map((value) => ({ $ref: getSchemaPath(value) })),
      receiptDetailsActionSchema,
    ],
  })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'edit', value: EditActionDto },
        { name: 'setType', value: SetTypeActionDto },
        { name: 'pairTransfer', value: PairTransferActionDto },
        { name: 'linkTransfer', value: LinkTransferActionDto },
        { name: 'unlinkTransfer', value: UnlinkTransferActionDto },
        { name: 'skip', value: SkipActionDto },
        { name: 'reviewIndividually', value: ReviewActionDto },
        { name: 'receipt', value: ReceiptActionDto },
        { name: 'receiptDetails', value: ReceiptDetailsActionDto },
        { name: 'correctRow', value: CorrectRowActionDto },
      ],
    },
  })
  action!:
    | EditActionDto
    | SetTypeActionDto
    | PairTransferActionDto
    | LinkTransferActionDto
    | UnlinkTransferActionDto
    | SkipActionDto
    | ReviewActionDto
    | ReceiptActionDto
    | ReceiptDetailsActionDto
    | CorrectRowActionDto;
}

export class RowSelectionDto extends RowTargetDto {
  @ApiProperty({ enum: ['select', 'selectGroup'] })
  @IsIn(['select', 'selectGroup'])
  kind!: 'select' | 'selectGroup';

  @ApiProperty()
  @IsBoolean()
  selected!: boolean;
}

export class PageSelectionDto {
  @ApiProperty({ enum: ['selectPage'] })
  @IsIn(['selectPage'])
  kind!: 'selectPage';

  @ApiProperty()
  @IsBoolean()
  selected!: boolean;
}

export class ScopeSelectionDto {
  @ApiProperty({ enum: ['selectScope', 'clearScope'] })
  @IsIn(['selectScope', 'clearScope'])
  kind!: 'selectScope' | 'clearScope';
}

const selectionActions = [RowSelectionDto, PageSelectionDto, ScopeSelectionDto];

export class SelectionDto extends ReviewMutationDto {
  @ApiProperty({ oneOf: selectionActions.map((value) => ({ $ref: getSchemaPath(value) })) })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'select', value: RowSelectionDto },
        { name: 'selectGroup', value: RowSelectionDto },
        { name: 'selectPage', value: PageSelectionDto },
        { name: 'selectScope', value: ScopeSelectionDto },
        { name: 'clearScope', value: ScopeSelectionDto },
      ],
    },
  })
  action!: RowSelectionDto | PageSelectionDto | ScopeSelectionDto;
}

export class MatchingActionDto {
  @ApiProperty({ enum: ['match'] })
  @IsIn(['match'])
  kind!: 'match';

  @ApiProperty({ pattern: viewVersion.source })
  @Matches(viewVersion)
  revision!: string;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 2000, uniqueItems: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  ids!: string[];

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  account!: string;

  @ApiPropertyOptional({ maxLength: 200 })
  @ValidateIf(
    (action: MatchingActionDto, value: unknown) =>
      action.categoryId === undefined || value !== undefined,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  category?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @IsUUID()
  categoryId?: string;
}

export class ExistingChoiceDto {
  @ApiProperty({ enum: ['EXISTING'] })
  @IsIn(['EXISTING'])
  kind!: 'EXISTING';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;
}

export class DeferChoiceDto {
  @ApiProperty({ enum: ['DEFER'] })
  @IsIn(['DEFER'])
  kind!: 'DEFER';
}

export class AccountProposalDto {
  @ApiProperty({ enum: ['ACCOUNT'] })
  @IsIn(['ACCOUNT'])
  kind!: 'ACCOUNT';

  @ApiProperty({ maxLength: 100 })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @ApiProperty({ enum: ACCOUNT_TYPES })
  @IsIn(ACCOUNT_TYPES)
  type!: AccountType;

  @ApiPropertyOptional({ enum: INSTITUTION_IDS, nullable: true })
  @ValidateIf((_item, value: unknown) => value !== undefined && value !== null)
  @IsIn(INSTITUTION_IDS)
  institutionId?: InstitutionId | null;
}

export class CategoryProposalDto {
  @ApiProperty({ enum: ['CATEGORY'] })
  @IsIn(['CATEGORY'])
  kind!: 'CATEGORY';

  @ApiProperty({ maxLength: CATEGORY_NAME_MAX_LENGTH })
  @IsString()
  @MinLength(1)
  @MaxLength(CATEGORY_NAME_MAX_LENGTH)
  name!: string;

  @ApiProperty({ enum: ['INCOME', 'EXPENSE'] })
  @IsIn(['INCOME', 'EXPENSE'])
  type!: 'INCOME' | 'EXPENSE';
}

export class ProposalChoiceDto {
  @ApiProperty({ enum: ['PROPOSAL'] })
  @IsIn(['PROPOSAL'])
  kind!: 'PROPOSAL';

  @ApiPropertyOptional({
    oneOf: [AccountProposalDto, CategoryProposalDto].map((value) => ({
      $ref: getSchemaPath(value),
    })),
  })
  @optional()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'ACCOUNT', value: AccountProposalDto },
        { name: 'CATEGORY', value: CategoryProposalDto },
      ],
    },
  })
  proposal?: AccountProposalDto | CategoryProposalDto;
}

export class MatchSelectionDto {
  @ApiProperty({ pattern: viewVersion.source })
  @Matches(viewVersion)
  groupId!: string;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 2000, uniqueItems: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  draftIds!: string[];

  @ApiProperty({
    oneOf: [ExistingChoiceDto, ProposalChoiceDto, DeferChoiceDto].map((value) => ({
      $ref: getSchemaPath(value),
    })),
  })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'EXISTING', value: ExistingChoiceDto },
        { name: 'PROPOSAL', value: ProposalChoiceDto },
        { name: 'DEFER', value: DeferChoiceDto },
      ],
    },
  })
  choice!: ExistingChoiceDto | ProposalChoiceDto | DeferChoiceDto;
}

export class MatchingDto extends ReviewMutationDto {
  @ApiPropertyOptional({ type: MatchingActionDto })
  @ValidateIf(
    (item: MatchingDto, value: unknown) => item.selections === undefined || value !== undefined,
  )
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => MatchingActionDto)
  action?: MatchingActionDto;

  @ApiPropertyOptional({ type: [MatchSelectionDto], minItems: 1, maxItems: 2000 })
  @ValidateIf(
    (item: MatchingDto, value: unknown) => item.action === undefined || value !== undefined,
  )
  @IsDefined()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => MatchSelectionDto)
  selections?: MatchSelectionDto[];
}

export class PageQueryDto {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 64, default: 1 })
  @optional()
  @Matches(/^(?:[1-9]|[1-5]\d|6[0-4])$/)
  page?: string;
}

export class RectangleDto {
  @ApiProperty({ minimum: 0 })
  @IsInt()
  @Min(0)
  left!: number;

  @ApiProperty({ minimum: 0 })
  @IsInt()
  @Min(0)
  top!: number;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  right!: number;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  bottom!: number;
}

class DocumentRevisionDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  revision!: string;
}

export class PageCheckDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['check'] })
  @IsIn(['check'])
  kind!: 'check';

  @ApiProperty()
  @IsBoolean()
  value!: boolean;
}

export class PageMaskDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['mask'] })
  @IsIn(['mask'])
  kind!: 'mask';

  @ApiProperty()
  @IsBoolean()
  value!: boolean;

  @ApiPropertyOptional({ type: RectangleDto })
  @ValidateIf((item: PageMaskDto, value: unknown) => item.value === true || value !== undefined)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RectangleDto)
  rectangle?: RectangleDto;
}

export class PageReplaceDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['replace'] })
  @IsIn(['replace'])
  kind!: 'replace';

  @ApiProperty({ type: [RectangleDto], maxItems: 64 })
  @IsArray()
  @ArrayMaxSize(64)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => RectangleDto)
  rectangles!: RectangleDto[];
}

export class RedactionsDto {
  @ApiProperty({ minimum: 1, maximum: 64 })
  @IsInt()
  @Min(1)
  @Max(64)
  page!: number;

  @ApiProperty({
    oneOf: [PageMaskDto, PageCheckDto, PageReplaceDto].map((value) => ({
      $ref: getSchemaPath(value),
    })),
  })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'mask', value: PageMaskDto },
        { name: 'check', value: PageCheckDto },
        { name: 'replace', value: PageReplaceDto },
      ],
    },
  })
  change!: PageMaskDto | PageCheckDto | PageReplaceDto;
}

export class ConsentDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['PAGE_RECOGNITION'] })
  @IsIn(['PAGE_RECOGNITION'])
  purpose!: 'PAGE_RECOGNITION';

  @ApiProperty()
  @IsBoolean()
  consent!: boolean;

  @ApiProperty({
    type: 'array',
    items: { type: 'integer', minimum: 1, maximum: 64 },
    maxItems: 64,
    uniqueItems: true,
  })
  @IsArray()
  @ArrayMaxSize(64)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(64, { each: true })
  reviewedPages!: number[];
}

export class ColumnsQueryDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 128 })
  @optional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  sheet?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 2000, default: 1 })
  @optional()
  @Matches(/^(?:[1-9]\d{0,2}|1\d{3}|2000)$/)
  headerRow?: string;
}

export class SuggestColumnsDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['suggest'] })
  @IsIn(['suggest'])
  kind!: 'suggest';

  @ApiProperty({ enum: ['TABLE_COLUMNS'] })
  @IsIn(['TABLE_COLUMNS'])
  purpose!: 'TABLE_COLUMNS';

  @ApiProperty({ enum: [true] })
  @IsIn([true])
  consent!: true;
}

export class ColumnFieldsDto implements ColumnFields {
  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  date!: string;

  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  title!: string;

  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  direction!: string;

  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  amount!: string;

  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  currency!: string;

  @ApiProperty({ maxLength: 256 })
  @IsString()
  @MaxLength(256)
  transfer!: string;

  @ApiPropertyOptional({ maxLength: 256 })
  @optional()
  @IsString()
  @MaxLength(256)
  account?: string;

  @ApiPropertyOptional({ maxLength: 256 })
  @optional()
  @IsString()
  @MaxLength(256)
  category?: string;
}

export class ApplyColumnsDto extends DocumentRevisionDto {
  @ApiProperty({ enum: ['applyColumns'] })
  @IsIn(['applyColumns'])
  kind!: 'applyColumns';

  @ApiProperty({ type: ColumnFieldsDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ColumnFieldsDto)
  fields!: ColumnFieldsDto;
}

export class ColumnMutationDto {
  @ApiProperty({
    oneOf: [SuggestColumnsDto, ApplyColumnsDto].map((value) => ({ $ref: getSchemaPath(value) })),
  })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => UnknownActionDto, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: 'kind',
      subTypes: [
        { name: 'suggest', value: SuggestColumnsDto },
        { name: 'applyColumns', value: ApplyColumnsDto },
      ],
    },
  })
  action!: SuggestColumnsDto | ApplyColumnsDto;
}
