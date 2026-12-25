/** `POST /ai/assistant-turns` 的各種回應，只用來產生 OpenAPI 描述。 */
import { ApiProperty } from '@nestjs/swagger';
import {
  AI_ENTRY_ACTIONS,
  AI_HELP_CODES,
  AI_NOT_FOUND_TARGETS,
  AI_REJECT_REASONS,
  AI_UNSUPPORTED_CODES,
  type AiEntryAction,
  type AiHelpCode,
  type AiNotFoundTarget,
  type AiRejectReason,
  type AiUnsupportedCode,
} from '@ledger/shared';
import { AssistantQueryDto } from './assistant-turn.dto';
import { TransactionDraftDto } from './parse-transaction-response.dto';

export class AssistantDraftsResponseDto {
  @ApiProperty({ enum: ['DRAFTS'] }) kind!: 'DRAFTS';
  @ApiProperty({ type: [TransactionDraftDto] }) drafts!: TransactionDraftDto[];
  @ApiProperty({ type: Boolean, description: '句子裡還有記帳以外的要求，沒有處理。' })
  hasOtherRequest!: boolean;
  @ApiProperty({ type: 'integer', description: '因帳本不能寫入而沒有列出的筆數。' })
  skippedReadOnlyCount!: number;
}

export class AssistantQueryResponseDto extends AssistantQueryDto {
  @ApiProperty({ enum: ['QUERY'] }) kind!: 'QUERY';
}

export class AssistantHelpResponseDto {
  @ApiProperty({ enum: ['HELP'] }) kind!: 'HELP';
  @ApiProperty({ enum: AI_HELP_CODES }) code!: AiHelpCode;
}

export class AssistantEntryActionResponseDto {
  @ApiProperty({ enum: ['ENTRY_ACTION'] }) kind!: 'ENTRY_ACTION';
  @ApiProperty({ enum: AI_ENTRY_ACTIONS }) action!: AiEntryAction;
}

export class AssistantUnsupportedResponseDto {
  @ApiProperty({ enum: ['UNSUPPORTED'] }) kind!: 'UNSUPPORTED';
  @ApiProperty({ enum: AI_UNSUPPORTED_CODES }) code!: AiUnsupportedCode;
}

export class AssistantNotFoundResponseDto {
  @ApiProperty({ enum: ['NOT_FOUND'] }) kind!: 'NOT_FOUND';
  @ApiProperty({ enum: AI_NOT_FOUND_TARGETS }) target!: AiNotFoundTarget;
  @ApiProperty({ type: String, description: '原句中連續的文字，1 至 50 字。' }) term!: string;
}

export class AssistantRejectedResponseDto {
  @ApiProperty({ enum: ['REJECTED'] }) kind!: 'REJECTED';
  @ApiProperty({ enum: AI_REJECT_REASONS }) reason!: AiRejectReason;
  @ApiProperty({ type: String, required: false, description: 'RANGE_TOO_LONG 以外都附帳本名稱。' })
  ledgerName?: string;
}

export class AssistantEmptyResponseDto {
  @ApiProperty({ enum: ['OUT_OF_SCOPE', 'UNCLEAR'] }) kind!: 'OUT_OF_SCOPE' | 'UNCLEAR';
}

export const ASSISTANT_TURN_RESPONSE_DTOS = [
  AssistantDraftsResponseDto,
  AssistantQueryResponseDto,
  AssistantHelpResponseDto,
  AssistantEntryActionResponseDto,
  AssistantUnsupportedResponseDto,
  AssistantNotFoundResponseDto,
  AssistantRejectedResponseDto,
  AssistantEmptyResponseDto,
] as const;
