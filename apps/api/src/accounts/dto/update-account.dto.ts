import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { ACCOUNT_TYPES } from '@ledger/shared';
import type { AccountType } from '@ledger/shared';
import { UpdateAccountDetailsDto } from './account-details.dto';
import type { UpdateAccountRequest } from '@ledger/shared';
import { TrimName } from '../../common/decorators/trim-name.decorator';

/**
 * 更新帳戶的請求形狀。可改名與種類相關資料。
 *
 * `initialBalance` 刻意不列在這裡。它是建立帳戶時記下的歷史事實，一旦開放事後修改，
 * 所有歷史餘額都會跟著平移，而畫面上看不出發生過這件事。
 *
 * 全域 `ValidationPipe` 開了 `forbidNonWhitelisted`（見 `main.ts`），所以帶著
 * `initialBalance` 的請求會被退回 400，而不是被默默丟棄——規則因此真的擋得住，
 * 不只是前端不顯示欄位而已。
 */
export class UpdateAccountDto extends UpdateAccountDetailsDto implements UpdateAccountRequest {
  @ApiPropertyOptional({ enum: ACCOUNT_TYPES, enumName: 'AccountType' })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsEnum(ACCOUNT_TYPES, { message: 'type must be a valid account type' })
  type?: AccountType;
  @ApiPropertyOptional({
    example: '台灣銀行',
    description: '去掉前後空白後驗證。',
    minLength: 1,
    maxLength: 50,
  })
  // 只有未送出才略過；明確送 null 時仍要驗證，避免把 null 寫進不可為空的名稱欄位。
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @TrimName()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  name?: string;
}
