import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Account, BalanceTrend, JwtPayload } from '@ledger/shared';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AccountsService } from './accounts.service';
import { CreateAccountDto } from './dto/create-account.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import { GetBalanceTrendQueryDto } from './dto/get-balance-trend-query.dto';
import { AccountResponseDto } from './dto/account-response.dto';

/**
 * 帳戶端點。與分類／交易不同，這裡**不在 `/ledgers/:id` 之下**，也不掛
 * `LedgerAccessGuard`——帳戶屬於使用者，跨帳本共用，與帳本角色無關。
 *
 * 授權模型比照 `UsersController` 的 `me` 端點：目標使用者一律取自 JWT
 * （`user.sub`），絕不取自路徑或 body。因此就算把路徑上的帳戶 id 換成別人的，
 * service 也會因為 `userId` 對不上而回 404。
 */
@ApiTags('accounts')
@ApiBearerAuth('jwt')
@Controller('accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Get()
  @ApiOkResponse({ type: [AccountResponseDto] })
  list(@CurrentUser() user: JwtPayload): Promise<Account[]> {
    return this.accounts.list(user.sub);
  }

  @Get('balance-trend')
  balanceTrend(
    @CurrentUser() user: JwtPayload,
    @Query() dto: GetBalanceTrendQueryDto,
  ): Promise<BalanceTrend> {
    return this.accounts.balanceTrend(user.sub, dto.endMonth, dto.months);
  }

  @Post()
  @ApiCreatedResponse({ type: AccountResponseDto })
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateAccountDto): Promise<Account> {
    return this.accounts.create(user.sub, dto);
  }

  @Patch(':accountId')
  @ApiOkResponse({ type: AccountResponseDto })
  update(
    @CurrentUser() user: JwtPayload,
    @Param('accountId') accountId: string,
    @Body() dto: UpdateAccountDto,
  ): Promise<Account> {
    return this.accounts.update(user.sub, accountId, dto);
  }

  @Delete(':accountId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: JwtPayload, @Param('accountId') accountId: string): Promise<void> {
    return this.accounts.remove(user.sub, accountId);
  }
}
