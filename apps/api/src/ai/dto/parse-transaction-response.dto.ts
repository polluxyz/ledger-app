import { ApiProperty } from '@nestjs/swagger';
import type { TransactionDraft, ParseTransactionResponse } from '@ledger/shared';

/** AI 交易草稿回應。 */
export class TransactionDraftDto implements TransactionDraft {
  @ApiProperty({ type: String }) ledgerId!: string;
  @ApiProperty({ enum: ['EXPENSE', 'INCOME', 'TRANSFER'] }) type!: TransactionDraft['type'];
  @ApiProperty({ type: Number, nullable: true }) amount!: number | null;
  @ApiProperty({ type: String, nullable: true }) date!: string | null;
  @ApiProperty({ type: String, nullable: true }) title!: string | null;
  @ApiProperty({ type: String, nullable: true }) categoryId!: string | null;
  @ApiProperty({ type: String, nullable: true }) newCategoryName!: string | null;
  @ApiProperty({ type: String, nullable: true }) accountId!: string | null;
  @ApiProperty({ type: [String] }) accountCandidateIds!: string[];
  @ApiProperty({ type: String, nullable: true }) toAccountId!: string | null;
  @ApiProperty({ type: [String] }) toAccountCandidateIds!: string[];
}

/** 解析結果包含草稿列表。 */
export class ParseTransactionResponseDto implements ParseTransactionResponse {
  @ApiProperty({ type: [TransactionDraftDto] }) drafts!: TransactionDraftDto[];
}
