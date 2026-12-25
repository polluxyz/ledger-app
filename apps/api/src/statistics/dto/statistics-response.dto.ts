import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type {
  CategoryIcon,
  LedgerStatistics,
  StatisticsEntries,
  StatisticsEntry,
  StatisticsGroup,
  StatisticsGroupKind,
  StatisticsPerson,
  StatisticsTotals,
  StatisticsTrend,
  StatisticsTrendMonth,
} from '@ledger/shared';

/** 對外回應的 OpenAPI 結構與 shared 契約同步；所有金額皆為最小貨幣單位的整數。 */
export class StatisticsTotalsDto implements StatisticsTotals {
  @ApiProperty({ type: 'integer', minimum: 0 })
  income!: number;

  @ApiProperty({ type: 'integer', minimum: 0 })
  expense!: number;

  @ApiProperty({ type: 'integer' })
  net!: number;
}

/** 兩個口徑套用同一組條件，包含尚未翻到的交易。 */
class StatisticsEntriesTotalsDto {
  @ApiProperty({ type: StatisticsTotalsDto })
  ledger!: StatisticsTotals;

  @ApiProperty({ type: StatisticsTotalsDto })
  mine!: StatisticsTotals;
}

/** 明細只公開分類的編號與名稱。 */
class StatisticsEntryCategoryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

/** 每筆明細只包含交易清單可公開的內容。 */
class StatisticsEntryDto implements StatisticsEntry {
  @ApiProperty({ type: String, format: 'date', description: '台灣曆日。' })
  date!: string;

  @ApiProperty({ type: String, nullable: true })
  title!: StatisticsEntry['title'];

  @ApiProperty({ type: StatisticsEntryCategoryDto, nullable: true })
  category!: StatisticsEntry['category'];

  @ApiProperty({ enum: ['CATEGORY', 'DIFFERENCE', 'BAD_DEBT', 'DEBT_FORGIVEN', 'UNCATEGORIZED'] })
  groupKind!: StatisticsEntry['groupKind'];

  @ApiProperty({ enum: ['EXPENSE', 'INCOME'] })
  direction!: StatisticsEntry['direction'];

  @ApiProperty({ type: 'integer', minimum: 1 })
  amount!: number;

  @ApiPropertyOptional({ format: 'uuid', description: '只有可點開的交易才有編號。' })
  transactionId?: string;
}

/** 摘要與明細頁面皆取自同一份資料。 */
export class StatisticsEntriesResponseDto implements StatisticsEntries {
  @ApiProperty({ type: StatisticsEntriesTotalsDto })
  totals!: StatisticsEntriesTotalsDto;

  @ApiProperty({ type: 'integer', minimum: 0 })
  count!: number;

  @ApiProperty({ type: [StatisticsEntryDto] })
  entries!: StatisticsEntry[];

  @ApiProperty({ type: 'integer', nullable: true, minimum: 0 })
  nextOffset!: number | null;

  @ApiProperty({ type: String, pattern: '^[0-9a-f]{64}$' })
  version!: string;
}

/** 只有真正的分類回傳此物件；固定分組不附任何往來或對象資料。 */
class StatisticsCategoryDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  icon!: CategoryIcon | null;
}

/** 百分比使用後端分配完成的萬分比，前端無須重算。 */
export class StatisticsGroupDto implements StatisticsGroup {
  @ApiProperty({ enum: ['CATEGORY', 'DIFFERENCE', 'BAD_DEBT', 'DEBT_FORGIVEN', 'UNCATEGORIZED'] })
  kind!: StatisticsGroupKind;

  @ApiProperty({ type: StatisticsCategoryDto, nullable: true })
  category!: StatisticsCategoryDto | null;

  @ApiProperty({ type: 'integer', minimum: 1 })
  amount!: number;

  @ApiProperty({ type: 'integer', minimum: 0, maximum: 10000 })
  percentageBps!: number;
}

/** 人員金額固定使用帳本口徑，包含已離開與非成員的歸屬。 */
export class StatisticsPersonDto implements StatisticsPerson {
  @ApiProperty()
  personId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  isMe!: boolean;

  @ApiProperty({ type: 'integer', minimum: 0 })
  expense!: number;

  @ApiProperty({ type: 'integer', minimum: 0 })
  income!: number;
}

/** 同一資料快照的摘要、分類與人員歸屬。 */
export class LedgerStatisticsResponseDto implements LedgerStatistics {
  @ApiProperty()
  ledgerId!: string;

  @ApiProperty({ example: '2026-10-01' })
  from!: string;

  @ApiProperty({ example: '2026-10-31' })
  to!: string;

  @ApiProperty({ type: StatisticsTotalsDto })
  ledger!: StatisticsTotalsDto;

  @ApiProperty({ type: StatisticsTotalsDto })
  mine!: StatisticsTotalsDto;

  @ApiProperty({ type: StatisticsTotalsDto })
  totals!: StatisticsTotalsDto;

  @ApiProperty({ type: [StatisticsGroupDto] })
  expenseGroups!: StatisticsGroupDto[];

  @ApiProperty({ type: [StatisticsGroupDto] })
  incomeGroups!: StatisticsGroupDto[];

  @ApiProperty({ type: [StatisticsPersonDto], nullable: true })
  people!: StatisticsPersonDto[] | null;
}

/** 完整台灣曆月的收支點，無交易的月份也存在。 */
class StatisticsTrendMonthDto extends StatisticsTotalsDto implements StatisticsTrendMonth {
  @ApiProperty({ example: '2026-10' })
  month!: string;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    nullable: true,
    description: '近 6 個合格月平均收入（分）',
    example: 12000,
  })
  movingAverageIncome!: number | null;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    nullable: true,
    description: '近 6 個合格月平均支出（分）',
    example: 8000,
  })
  movingAverageExpense!: number | null;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: 6,
    description: '窗口內合格月數',
    example: 4,
  })
  movingAverageMonthCount!: number;
}

/** 趨勢資料依月份由舊到新排列。 */
export class StatisticsTrendResponseDto implements StatisticsTrend {
  @ApiProperty()
  ledgerId!: string;

  @ApiProperty({ type: [StatisticsTrendMonthDto] })
  months!: StatisticsTrendMonthDto[];

  @ApiProperty({ type: 'integer', minimum: 0, nullable: true })
  averageIncome!: number | null;

  @ApiProperty({ type: 'integer', minimum: 0, nullable: true })
  averageExpense!: number | null;

  @ApiProperty({ type: 'integer', minimum: 0, maximum: 24 })
  averageMonthCount!: number;
}
