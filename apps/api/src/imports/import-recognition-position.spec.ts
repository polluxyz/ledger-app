/** 用虛構掃描頁重現同列收到兩種位置，核對送件格式及收件檢查。 */
import { createCanvas } from '@napi-rs/canvas';
import { z } from 'zod';
import { documentReplySchema } from '../claude-cli/import-recognizer-wire';
import { documentRecognition } from './import-recognition-format';
import { prepareRecognitionDocument } from './import-recognizer-delivery';

// 使用上傳額度實際計算的格式，逐一驗證位置缺漏、混用及合法回覆。
describe('文件位置與來源類型一致', () => {
  const region = { x: 1, y: 1, width: 20, height: 15 };
  const reply = (position: object) => ({
    pages: [{ page: 1, rows: [{ kind: 'NOTE', ...position }] }],
  });

  it('跨批方向只接受接續列的收入或支出，舊回覆可省略方向', () => {
    const accept = (disposition: string, continuationDirection?: string) => {
      const row = {
        ordinal: 1,
        reference: 'A1',
        positions: [{ page: 1, row: 1 }],
        disposition,
        ...(continuationDirection && { continuationDirection }),
      };
      return documentReplySchema.safeParse({ kind: 'document', pages: [{ page: 1, rows: [row] }] })
        .success;
    };
    expect(accept('continuation')).toBe(true);
    expect(accept('continuation', 'IN')).toBe(true);
    expect(accept('continuation', 'OUT')).toBe(true);
    expect(accept('continuation', 'UNKNOWN')).toBe(false);
    expect(accept('transaction', 'IN')).toBe(false);
  });

  it.each(['PDF', 'IMAGE'] as const)('%s 只能填本次要求的位置', (sourceType) => {
    const png = createCanvas(360, 160).toBuffer('image/png');
    const { input, serialized } = prepareRecognitionDocument({
      sourceType,
      pages: [{ page: 1, png }],
    });
    const modelSchema = documentRecognition.jsonSchema(input);
    expect(serialized.jsonSchema).toBe(JSON.stringify(modelSchema));
    const schema = z.fromJSONSchema(modelSchema);
    const valid = sourceType === 'PDF' ? { row: 1 } : { region };
    const other = sourceType === 'PDF' ? { region } : { row: 1 };
    expect(schema.safeParse(reply(valid)).success).toBe(true);
    expect(documentRecognition.parse(reply(valid), input)).toBeDefined();
    for (const invalid of [{ row: 1, region }, {}, other]) {
      expect(documentRecognition.parse(reply(invalid), input)).toBeUndefined();
      expect(schema.safeParse(reply(invalid)).success).toBe(false);
    }
  });
});
