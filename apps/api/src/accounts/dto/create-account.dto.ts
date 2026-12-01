import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import {
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ACCOUNT_TYPES, MAX_INITIAL_BALANCE_CENTS } from '@ledger/shared';
import type { AccountType } from '@ledger/shared';
import { Type } from 'class-transformer';
import { AccountDetailsDto, CreditCardDetailsDto } from './account-details.dto';
import type { CreateAccountRequest } from '@ledger/shared';
import { TrimName } from '../../common/decorators/trim-name.decorator';

/** 新增帳戶的請求形狀。 */
export class CreateAccountDto extends AccountDetailsDto implements CreateAccountRequest {
  @ApiProperty({ enum: ACCOUNT_TYPES, enumName: 'AccountType' })
  @IsEnum(ACCOUNT_TYPES, { message: 'type must be a valid account type' })
  type!: AccountType;

  @ApiPropertyOptional({ type: CreditCardDetailsDto })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => CreditCardDetailsDto)
  creditCard?: CreditCardDetailsDto;
  @ApiProperty({
    example: '國泰世華',
    description: '去掉前後空白後驗證。',
    minLength: 1,
    maxLength: 50,
  })
  @TrimName()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  name!: string;

  /**
   * 開始使用本系統時該帳戶已有的金額，省略時為 0。
   *
   * **刻意不加 `@Min(0)`**：信用卡在導入前就有欠款是常態，餘額為負是正確的表達，
   * 不是錯誤輸入。
   */
  @ApiPropertyOptional({
    description: '開始使用本系統時已有的金額；單位：分（0.01 元），可為負。',
    example: 500000,
    default: 0,
    minimum: -MAX_INITIAL_BALANCE_CENTS,
    maximum: MAX_INITIAL_BALANCE_CENTS,
  })
  @IsOptional()
  @IsInt()
  @Min(-MAX_INITIAL_BALANCE_CENTS)
  @Max(MAX_INITIAL_BALANCE_CENTS)
  initialBalance?: number;
}
