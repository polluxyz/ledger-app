/** 要求的格式邊界：字數上限，以及錯誤訊息指到實際出錯的欄位。 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import { AssistantTurnDto } from './dto/assistant-turn.dto';

const body = {
  text: '虛構',
  ledgerId: '11111111-1111-4111-8111-111111111111',
  today: '2040-03-15',
};

async function messagesOf(change: Record<string, unknown>): Promise<string[]> {
  const flatten = (errors: ValidationError[]): string[] =>
    errors.flatMap((error) => [
      ...Object.values(error.constraints ?? {}),
      ...flatten(error.children ?? []),
    ]);
  return flatten(await validate(plainToInstance(AssistantTurnDto, { ...body, ...change })));
}

describe('AssistantTurnDto', () => {
  it('200 字可以，201 字不行', async () => {
    await expect(messagesOf({ text: '字'.repeat(200) })).resolves.toEqual([]);
    await expect(messagesOf({ text: '字'.repeat(201) })).resolves.not.toEqual([]);
  });

  it('日期錯誤的訊息用實際欄位名稱', async () => {
    await expect(messagesOf({ today: '2040-02-30' })).resolves.toEqual([
      'today must be a real date',
    ]);
    const previousQuery = {
      ledgerId: body.ledgerId,
      from: '2040-02-30',
      to: '2040-03-01',
      perspective: 'LEDGER',
      categoryIds: [],
      includeUncategorized: false,
    };
    await expect(messagesOf({ previousQuery })).resolves.toContain('from must be a real date');
  });
});
