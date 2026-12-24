import type {
  GetStatisticsEntriesQuery,
  StatisticsDirection,
  StatisticsPerspective,
} from '@ledger/shared';
import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, Matches, Max, Min, ValidateIf } from 'class-validator';
import { GetLedgerStatisticsDto, INVALID_STATISTICS_FILTER } from './get-statistics.dto';

const filterError = { message: INVALID_STATISTICS_FILTER };
const versionPattern = '^[0-9a-f]{64}$';
const perspectives = ['LEDGER', 'MINE'] as const;
const directions = ['EXPENSE', 'INCOME'] as const;

/** 只接受十進位整數，保留陣列與其他格式給驗證器拒絕。 */
function QueryInteger(): PropertyDecorator {
  return Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value,
  );
}

/** 共用日期與分類驗證；全域驗證會拒絕明細不支援的其他參數。 */
export class GetStatisticsEntriesDto
  extends PickType(GetLedgerStatisticsDto, ['from', 'to', 'categoryIds', 'includeUncategorized'])
  implements GetStatisticsEntriesQuery
{
  @ApiProperty({ enum: perspectives })
  @IsIn(perspectives, filterError)
  perspective!: StatisticsPerspective;

  @ApiPropertyOptional({ enum: directions })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsIn(directions, filterError)
  direction?: StatisticsDirection;

  @ApiProperty({ type: 'integer', minimum: 1, maximum: 50 })
  @QueryInteger()
  @IsInt(filterError)
  @Min(1, filterError)
  @Max(50, filterError)
  limit!: number;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: '上一頁的 nextOffset，與 version 一起傳。',
  })
  @QueryInteger()
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsInt(filterError)
  @Min(0, filterError)
  @Max(Number.MAX_SAFE_INTEGER, filterError)
  offset?: number;

  @ApiPropertyOptional({
    type: String,
    pattern: versionPattern,
    description: '上一頁的 version，與 offset 一起傳。',
  })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @Matches(new RegExp(versionPattern), filterError)
  version?: string;
}
