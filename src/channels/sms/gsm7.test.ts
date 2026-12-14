import { smsParts, smsSize, toGsm7, UNKNOWN_CHARACTER } from './gsm7.js';

describe('toGsm7', () => {
  it('transliterates a Portuguese sentence to plain GSM-7, without accents', () => {
    expect(
      toGsm7(
        'Informação: a sua declaração de «Impostos» nº 12 está disponível até às 15h – ' +
          'obrigado, Conceição! Avó, pão, coração, Ângela, ÉVORA…',
      ),
    ).toBe(
      'Informacao: a sua declaracao de "Impostos" no 12 esta disponivel ate as 15h - ' +
        'obrigado, Conceicao! Avo, pao, coracao, Angela, EVORA...',
    );
  });

  it('removes even the accents GSM-7 has (é, à, Ç, ü)', () => {
    expect(toGsm7('é à Ç ü ñ Ä')).toBe('e a C u n A');
  });

  it('replaces quotes, dashes, spaces and the extension table', () => {
    expect(toGsm7('“a” ‘b’ c—d e\u00a0f g\u202fh 5€ [x] {y} a|b a\\b ~ 2^3')).toBe(
      "\"a\" 'b' c-d e f g h 5EUR (x) (y) a/b a/b - 2'3",
    );
  });

  it('keeps line breaks, drops other control and invisible characters', () => {
    expect(toGsm7('linha 1\r\nlinha 2\rlinha 3\u0007\u200b\tfim')).toBe(
      'linha 1\nlinha 2\nlinha 3 fim',
    );
  });

  it('turns what has no equivalent into "?"', () => {
    expect(toGsm7('ok 👍 中')).toBe(`ok ${UNKNOWN_CHARACTER} ${UNKNOWN_CHARACTER}`);
  });

  it('gives a text smsSize counts as GSM-7', () => {
    expect(smsSize(toGsm7('São Tomé e Príncipe — 1 500,00 STN «pago» 😀')).encoding).toBe('gsm7');
  });
});

describe('smsParts', () => {
  const text = (length: number) => 'a'.repeat(length);

  it.each([
    [1, 1],
    [160, 1],
    [161, 2],
    [306, 2],
    [307, 3],
    [459, 3],
    [460, 4],
  ])('%i GSM-7 characters take %i part(s)', (length, parts) => {
    expect(smsParts(text(length))).toBe(parts);
  });

  it('counts an extension character as two septets, never split between parts', () => {
    expect(smsSize(`${text(158)}€`)).toEqual({ encoding: 'gsm7', units: 160, parts: 1 });
    expect(smsSize(`${text(159)}€`)).toEqual({ encoding: 'gsm7', units: 161, parts: 2 });
    // 152 septets, then a two-septet character: it moves to the second part whole.
    expect(smsSize(`${text(152)}€${text(152)}`)).toEqual({
      encoding: 'gsm7',
      units: 306,
      parts: 3,
    });
  });

  it('falls back to UCS-2 (70 / 67) for text outside GSM-7', () => {
    expect(smsSize(`${text(69)}ã`)).toEqual({ encoding: 'ucs2', units: 70, parts: 1 });
    expect(smsSize(`${text(70)}ã`)).toEqual({ encoding: 'ucs2', units: 71, parts: 2 });
    expect(smsSize(`${text(133)}ã`).parts).toBe(2);
    expect(smsSize(`${text(134)}ã`).parts).toBe(3);
  });
});
