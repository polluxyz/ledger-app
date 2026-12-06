import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  INSTITUTION_IDS,
  BANK_ACCOUNT_LAST_DIGITS_PATTERN,
  CREDIT_CARD_DAY_MIN,
  CREDIT_CARD_DAY_MAX,
} from '@ledger/shared';
import type { InstitutionId } from '@ledger/shared';
import { TrimName } from '../../common/decorators/trim-name.decorator';

/** 信用卡日期的獨立驗證。 */
export class CreditCardDetailsDto {
  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: CREDIT_CARD_DAY_MIN,
    maximum: CREDIT_CARD_DAY_MAX,
  })
  @IsOptional()
  @IsInt()
  @Min(CREDIT_CARD_DAY_MIN)
  @Max(CREDIT_CARD_DAY_MAX)
  statementDay?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: CREDIT_CARD_DAY_MIN,
    maximum: CREDIT_CARD_DAY_MAX,
  })
  @IsOptional()
  @IsInt()
  @Min(CREDIT_CARD_DAY_MIN)
  @Max(CREDIT_CARD_DAY_MAX)
  paymentDueDay?: number | null;
}

/** 種類相關欄位先驗格式，跨欄位規則由 service 處理。 */
export class AccountDetailsDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    enum: INSTITUTION_IDS,
    description: '銀行、信用卡必填',
  })
  @IsOptional()
  @IsIn(INSTITUTION_IDS)
  institutionId?: InstitutionId | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    pattern: BANK_ACCOUNT_LAST_DIGITS_PATTERN.source,
  })
  @TrimName()
  @IsOptional()
  @IsString({ message: 'bankAccountLastDigits must be a string' })
  @Matches(BANK_ACCOUNT_LAST_DIGITS_PATTERN, {
    message: 'bankAccountLastDigits must contain 5 or 6 ASCII digits',
  })
  bankAccountLastDigits?: string | null;
}

/** PATCH 可用 null 清除日期。 */
export class UpdateAccountDetailsDto extends AccountDetailsDto {
  @ApiPropertyOptional({ type: CreditCardDetailsDto, nullable: true })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CreditCardDetailsDto)
  creditCard?: CreditCardDetailsDto | null;
}
