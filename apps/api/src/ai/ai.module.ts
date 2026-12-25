import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../users/users.service';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { AssistantTurnService } from './assistant-turn.service';
import { AiUserThrottleGuard } from './ai-user-throttle.guard';
import { unavailableTokenSource, VERTEX_TOKEN_SOURCE } from './access-token-source';
import { LLM_PROVIDER } from './llm-provider';
import { createLlmProvider } from './llm-provider.factory';
import { AiQuotaService } from './ai-quota.service';
import { AI_CLOCK, AI_QUOTA_LIMITS } from './ai-quota.tokens';
import type { Env } from '../config/env.validation';
import { GoogleAccessTokenSource } from './google-access-token-source';

/** provider 以 token 注入，測試與日後模型替換均不改解析流程。 */
@Module({
  controllers: [AiController],
  providers: [
    AiService,
    AssistantTurnService,
    AiQuotaService,
    UsersService,
    AiUserThrottleGuard,
    {
      provide: LLM_PROVIDER,
      inject: [ConfigService, VERTEX_TOKEN_SOURCE],
      useFactory: createLlmProvider,
    },
    {
      provide: VERTEX_TOKEN_SOURCE,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        ['vertex', 'vertex-anthropic'].includes(config.get('LLM_PROVIDER', { infer: true }) ?? '')
          ? new GoogleAccessTokenSource(
              config.get('GOOGLE_APPLICATION_CREDENTIALS', { infer: true }),
            )
          : unavailableTokenSource,
    },
    { provide: AI_CLOCK, useValue: () => new Date() },
    {
      provide: AI_QUOTA_LIMITS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        perUserDaily: config.get('AI_PARSE_DAILY_LIMIT_PER_USER', { infer: true }) ?? 50,
        globalDaily: config.get('AI_DAILY_LIMIT_GLOBAL', { infer: true }) ?? 500,
        maxOutputTokens: config.get('AI_PARSE_MAX_OUTPUT_TOKENS', { infer: true }) ?? 4096,
      }),
    },
  ],
})
export class AiModule {}
