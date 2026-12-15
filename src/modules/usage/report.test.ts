import { csvField, usageCsv, type UsageReport } from './report.js';

describe('csvField', () => {
  it('quotes commas, quotes and line breaks (RFC 4180)', () => {
    expect(csvField('Finanças')).toBe('Finanças');
    expect(csvField('Saúde, Direção')).toBe('"Saúde, Direção"');
    expect(csvField('o "GovPay"')).toBe('"o ""GovPay"""');
    expect(csvField('duas\nlinhas')).toBe('"duas\nlinhas"');
  });

  it('defuses text a spreadsheet would run as a formula', () => {
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField('+351')).toBe("'+351");
    expect(csvField('-1')).toBe("'-1");
    expect(csvField('@SUM')).toBe("'@SUM");
  });

  it('writes numbers as they are and null as empty', () => {
    expect(csvField(-3)).toBe('-3');
    expect(csvField(null)).toBe('');
  });
});

describe('usageCsv', () => {
  it('writes a header and one CRLF line per row, without totals', () => {
    const report: UsageReport = {
      from: '2026-12-01',
      to: '2026-12-31',
      groupBy: 'system',
      rows: [
        {
          id: 'a1',
          name: 'govpay',
          institution: { id: 'inst-financas', name: 'Ministério das Finanças, Comércio' },
          smsMessages: 3,
          smsParts: 5,
          emails: 2,
        },
      ],
      totals: { smsMessages: 3, smsParts: 5, emails: 2 },
    };
    expect(usageCsv(report)).toBe(
      'id,name,institution_id,institution_name,sms_messages,sms_parts,emails\r\n' +
        'a1,govpay,inst-financas,"Ministério das Finanças, Comércio",3,5,2\r\n',
    );
  });
});
