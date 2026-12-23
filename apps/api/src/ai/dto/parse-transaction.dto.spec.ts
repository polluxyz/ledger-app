import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ParseTransactionDto } from './parse-transaction.dto';

/** 驗證輸入的字數、日曆日，以及選填類型只接受指定值。 */
describe('ParseTransactionDto', () => {
  const base = {
    ledgerId: '00000000-0000-4000-8000-000000000000',
    today: '2024-02-29',
    text: ' 早餐 ',
  };
  it('trims and accepts 200 characters including emoji', async () => {
    const dto = plainToInstance(ParseTransactionDto, base);
    expect(dto.text).toBe('早餐');
    expect(await validate(dto)).toEqual([]);
    expect(
      await validate(
        plainToInstance(ParseTransactionDto, { ...base, text: ` ${'🍳'.repeat(200)} ` }),
      ),
    ).toEqual([]);
  });
  it.each(['EXPENSE', 'INCOME', 'TRANSFER'] as const)('accepts requestedType %s', async (type) => {
    const dto = plainToInstance(ParseTransactionDto, { ...base, requestedType: type });
    expect(await validate(dto)).toEqual([]);
    expect(dto.requestedType).toBe(type);
  });
  it.each([null, '', ['EXPENSE'], 'expense', 'UNKNOWN'].map((value) => ({ value })))(
    'SC-P7.4: rejects requestedType $value',
    async ({ value }) => {
      const dto = plainToInstance(ParseTransactionDto, { ...base, requestedType: value });
      expect(await validate(dto)).toEqual([expect.objectContaining({ property: 'requestedType' })]);
    },
  );
  it.each([
    { text: ' ' },
    { text: 'a'.repeat(201) },
    { text: 12 },
    { ledgerId: 'bad' },
    { today: '2026-02-30' },
    { today: '1900-02-29' },
    { today: 1 },
  ])('rejects invalid input %p', async (overrides) => {
    expect(
      (await validate(plainToInstance(ParseTransactionDto, { ...base, ...overrides }))).length,
    ).toBeGreaterThan(0);
  });
});
