import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsString,
  IsUUID,
  Length,
  ValidateBy,
  ValidateIf,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  AI_TEXT_MAX_LENGTH,
  type AssistantQuery,
  type AssistantTurnRequest,
  type StatisticsDirection,
  type StatisticsPerspective,
} from '@ledger/shared';
import { isRealDate } from '../ai-draft-validation';

const PERSPECTIVES = ['LEDGER', 'MINE'] as const;
const DIRECTIONS = ['EXPENSE', 'INCOME'] as const;
const MAX_QUERY_CATEGORIES = 50;
const MAX_RANGE_DAYS = 366;

/** 起訖日都含在內。起日本身無效時由它自己的驗證回報，這裡不重複。 */
function isRangeEnd(to: unknown, args?: ValidationArguments): boolean {
  if (!isRealDate(to)) return false;
  const from = (args?.object as { from?: unknown }).from;
  if (!isRealDate(from)) return true;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  return days >= 1 && days <= MAX_RANGE_DAYS;
}

const RealDate = () =>
  ValidateBy({
    name: 'isRealDate',
    validator: {
      validate: isRealDate,
      defaultMessage: (args) => `${args?.property} must be a real date`,
    },
  });

/**
 * 查詢條件。回應的 `QUERY` 與下一次要求的 `previousQuery` 是同一個形狀。
 *
 * 前端送回來的內容不可信：格式在這裡擋下回 400，帳本與分類是否仍可用則由清單建立時判斷。
 */
export class AssistantQueryDto implements AssistantQuery {
  @ApiProperty({ type: String, format: 'uuid' })
  @IsUUID()
  ledgerId!: string;

  @ApiProperty({ type: String, format: 'date' })
  @RealDate()
  from!: string;

  @ApiProperty({ type: String, format: 'date', description: '含當日，和 from 最多相距 366 天。' })
  @ValidateBy({
    name: 'isRangeEnd',
    validator: {
      validate: isRangeEnd,
      defaultMessage: () => `to must be a real date within ${MAX_RANGE_DAYS} days from from`,
    },
  })
  to!: string;

  @ApiProperty({ enum: PERSPECTIVES })
  @IsIn(PERSPECTIVES)
  perspective!: StatisticsPerspective;

  @ApiPropertyOptional({ enum: DIRECTIONS })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsIn(DIRECTIONS)
  direction?: StatisticsDirection;

  @ApiProperty({
    type: 'array',
    items: { type: 'string', format: 'uuid' },
    maxItems: MAX_QUERY_CATEGORIES,
  })
  @IsArray()
  @ArrayMaxSize(MAX_QUERY_CATEGORIES)
  @IsUUID(undefined, { each: true })
  categoryIds!: string[];

  @ApiProperty({ type: Boolean })
  @IsBoolean()
  includeUncategorized!: boolean;
}

/** 文字、帳本與今天的規則和記帳端點相同。 */
export class AssistantTurnDto implements AssistantTurnRequest {
  @ApiProperty({ type: String, minLength: 1, maxLength: AI_TEXT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, AI_TEXT_MAX_LENGTH)
  text!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  @IsUUID()
  ledgerId!: string;

  @ApiProperty({ type: String, format: 'date', example: '2026-10-21' })
  @RealDate()
  today!: string;

  @ApiPropertyOptional({ type: () => AssistantQueryDto })
  // 只略過未提供的欄位，明確傳入 null 也要拒絕。
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => AssistantQueryDto)
  previousQuery?: AssistantQueryDto;
}
