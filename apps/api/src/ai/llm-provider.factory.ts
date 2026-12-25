import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCode } from '@ledger/shared';
import type { Env } from '../config/env.validation';
import { AppException } from '../common/exceptions/app.exception';
import { FakeLlmProvider } from './fake-llm.provider';
import { GlmLlmProvider } from './glm-llm.provider';
import type { LLMProvider } from './llm-provider';
import { unavailableTokenSource, type AccessTokenSource } from './access-token-source';
import { OpenAiCompatibleLlmProvider } from './openai-compatible-llm.provider';
import { AnthropicVertexLlmProvider } from './anthropic-vertex-llm.provider';
import { ClaudeCliLlmProvider } from './claude-cli-llm.provider';

/**
 * 依 `LLM_PROVIDER` 選模型。設定不完整只影響 AI 請求，不能阻止其他記帳功能啟動，
 * 也不能悄悄改用 fake——那會讓正式環境回出假草稿。
 */
export function createLlmProvider(
  config: ConfigService<Env, true>,
  tokenSource: AccessTokenSource = unavailableTokenSource,
): LLMProvider {
  const selected = config.get('LLM_PROVIDER', { infer: true });
  if (selected === 'fake') return new FakeLlmProvider();
  if (selected === 'claude-cli') {
    const settings = config.get('aiTextSettings', { infer: true });
    return settings ? new ClaudeCliLlmProvider(settings) : unconfiguredProvider(selected);
  }
  if (selected === 'vertex-anthropic') {
    const project = config.get('VERTEX_PROJECT_ID', { infer: true })?.trim();
    // model 不 trim：含空白就不是合法的單一路徑片段，不能悄悄修正後送出。
    const model = config.get('VERTEX_MODEL', { infer: true });
    const location = config.get('VERTEX_LOCATION', { infer: true }) ?? 'global';
    if (
      !project ||
      !model ||
      model.trim() !== model ||
      location !== 'global' ||
      !/^[A-Za-z0-9._@-]+$/.test(model)
    ) {
      return unconfiguredProvider('vertex-anthropic');
    }
    return new AnthropicVertexLlmProvider({
      descriptor: { configured: true, provider: 'vertex-anthropic', model },
      url: `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/anthropic/models/${encodeURIComponent(model)}:rawPredict`,
      getBearerToken: () => tokenSource.getAccessToken(),
      timeoutMs: 60_000,
    });
  }
  if (selected === 'vertex') {
    const project = config.get('VERTEX_PROJECT_ID', { infer: true })?.trim();
    const model = config.get('VERTEX_MODEL', { infer: true })?.trim();
    if (!project || !model) return unconfiguredProvider('vertex');
    const location = config.get('VERTEX_LOCATION', { infer: true }) ?? 'global';
    const host =
      location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    return new OpenAiCompatibleLlmProvider({
      descriptor: { configured: true, provider: 'vertex', model },
      url: `https://${host}/v1/projects/${project}/locations/${location}/endpoints/openapi/chat/completions`,
      model,
      getBearerToken: () => tokenSource.getAccessToken(),
      timeoutMs: 60_000,
    });
  }
  if (selected !== 'glm') return unconfiguredProvider('disabled');
  const apiKey = config.get('GLM_API_KEY', { infer: true })?.trim();
  const model = config.get('GLM_MODEL', { infer: true })?.trim();
  if (apiKey && model) {
    return new GlmLlmProvider(
      apiKey,
      model,
      config.get('GLM_BASE_URL', { infer: true }),
      config.get('GLM_REASONING_EFFORT', { infer: true }),
    );
  }
  return unconfiguredProvider('glm');
}

/** 設定缺漏在扣額度前拒絕，不能回退到其他 provider。 */
function unconfiguredProvider(provider: string): LLMProvider {
  return {
    // 讓 AiService 在扣額度前就擋下；complete 仍丟錯當保險。
    descriptor: { configured: false, provider, model: null },
    complete: () => {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.AI_NOT_CONFIGURED,
        'AI is not configured.',
      );
    },
  };
}
