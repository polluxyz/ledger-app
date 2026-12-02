import { ApiProperty } from '@nestjs/swagger';
import {
  ACCOUNT_TYPES,
  INSTITUTION_IDS,
  BANK_ACCOUNT_LAST_DIGITS_PATTERN,
  CREDIT_CARD_DAY_MIN,
  CREDIT_CARD_DAY_MAX,
} from '@ledger/shared';
import type { Account, AccountType, CreditCardDetails, InstitutionId } from '@ledger/shared';

/** 回傳的信用卡日期一律包含兩個欄位。 */
class CreditCardResponseDto implements CreditCardDetails {
  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: CREDIT_CARD_DAY_MIN,
    maximum: CREDIT_CARD_DAY_MAX,
  })
  statementDay!: number | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: CREDIT_CARD_DAY_MIN,
    maximum: CREDIT_CARD_DAY_MAX,
  })
  paymentDueDay!: number | null;
}

/** 帳戶的公開回應格式，與共用型別一致。 */
export class AccountResponseDto implements Account {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() initialBalance!: number;
  @ApiProperty() balance!: number;
  @ApiProperty() isTemporary!: boolean;
  @ApiProperty() hasTransactions!: boolean;
  @ApiProperty({ enum: ACCOUNT_TYPES, enumName: 'AccountType', nullable: true })
  type!: AccountType | null;
  @ApiProperty({
    type: String,
    nullable: true,
    enum: INSTITUTION_IDS,
  })
  institutionId!: InstitutionId | null;
  @ApiProperty({ type: String, nullable: true })
  institutionName!: string | null;
  @ApiProperty({ type: String, nullable: true, pattern: BANK_ACCOUNT_LAST_DIGITS_PATTERN.source })
  bankAccountLastDigits!: string | null;
  @ApiProperty({ type: CreditCardResponseDto, nullable: true })
  creditCard!: CreditCardDetails | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
