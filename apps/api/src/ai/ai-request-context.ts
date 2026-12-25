/** 從 HTTP 邊界開始計時，並把中斷訊號傳給文字監督器。 */
import { HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@ledger/shared';
import type { RequestHandler } from 'express';
import { AppException } from '../common/exceptions/app.exception';
import { CLAUDE_TEXT_TIMEOUT_MS } from '../claude-cli/claude-text-wire';

const deadlines = new WeakMap<object, number>();

export const markAiRequestDeadline: RequestHandler = (request, _response, next) => {
  deadlines.set(request, Date.now() + CLAUDE_TEXT_TIMEOUT_MS);
  next();
};

export function aiRequestDeadline(request: object): number {
  return deadlines.get(request) ?? Date.now() + CLAUDE_TEXT_TIMEOUT_MS;
}

export function aiUnavailable(): AppException {
  return new AppException(
    HttpStatus.SERVICE_UNAVAILABLE,
    ErrorCode.AI_UNAVAILABLE,
    'AI is temporarily unavailable. Please try again later.',
  );
}
