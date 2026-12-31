/** 在扣頁前準備模型輸入，並且只重試尚未交付資料的領取名額。 */
import { setTimeout as delay } from 'node:timers/promises';
import { serializeClaudeCliInput } from '../claude-cli/claude-cli';
import { recognizerPngBytes } from '../claude-cli/import-recognizer-wire';
import type { DocumentRecognitionInput } from '../claude-cli/recognizer-operation';
import {
  padTableSuggestionCopy,
  prepareDocumentUpload,
  tableSuggestionUploadLimit,
} from '../claude-cli/upload-gate-budget';
import { ImportRecognitionFailure } from './import-recognition';
import { documentRecognition } from './import-recognition-format';
import type { ImportRecognizerClient, ImportRecognizerSlot } from './import-recognizer-client';

const busyWaitMs = 10_000;
const pollMs = 250;

/** 截止後取消仍在等待回覆的名額請求。已領到的名額保留原本的送件期限。 */
export async function claimRecognition(
  client: ImportRecognizerClient,
  signal: AbortSignal,
  deadlineAtMs: number,
  uploadLimitBytes: number,
): Promise<ImportRecognizerSlot> {
  const ends = performance.now() + busyWaitMs;
  let waiting: AbortSignal | undefined;
  while (true) {
    if (waiting?.aborted) throw new ImportRecognitionFailure('BUSY');
    if (signal.aborted) throw new ImportRecognitionFailure('OTHER');
    if (Date.now() >= deadlineAtMs) throw new ImportRecognitionFailure('TIMEOUT');
    const claim = await client.claim({ signal, waiting, deadlineAtMs, uploadLimitBytes });
    if (claim.kind === 'ready') return claim.slot;
    if (claim.kind === 'failed') {
      if (waiting?.aborted) throw new ImportRecognitionFailure('BUSY');
      throw claim.failure;
    }
    const remaining = Math.min(ends - performance.now(), deadlineAtMs - Date.now());
    if (remaining <= 0) throw new ImportRecognitionFailure('BUSY');
    waiting ??= AbortSignal.timeout(Math.ceil(remaining));
    await delay(Math.min(pollMs, remaining), undefined, {
      signal: AbortSignal.any([signal, waiting]),
    }).catch(() => undefined);
    if (performance.now() >= ends) throw new ImportRecognitionFailure('BUSY');
  }
}

/** 額度與交付皆取自同一份補過大小的副本。 */
export function prepareRecognitionDocument({ sourceType, pages }: DocumentRecognitionInput) {
  try {
    if (pages.reduce((total, page) => total + page.png.length, 0) > recognizerPngBytes)
      throw new ImportRecognitionFailure('OTHER');
    const upload = prepareDocumentUpload(pages, (prepared) => ({
      input: serializeClaudeCliInput(
        documentRecognition.toContent({ sourceType, pages: prepared }),
      ),
      systemPrompt: documentRecognition.systemPrompt,
      jsonSchema: JSON.stringify(documentRecognition.jsonSchema({ sourceType, pages: prepared })),
    }));
    if (upload.pages.reduce((total, page) => total + page.png.length, 0) > recognizerPngBytes)
      throw new ImportRecognitionFailure('OTHER');
    return {
      input: { sourceType, pages: upload.pages },
      serialized: upload.serialized,
      limitBytes: upload.limitBytes,
    };
  } catch {
    throw new ImportRecognitionFailure('OTHER');
  }
}

export function prepareRecognitionSuggestion(copy: string) {
  const padded = padTableSuggestionCopy(copy);
  return { copy: padded, limitBytes: tableSuggestionUploadLimit(padded) };
}
