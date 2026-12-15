import { describe, expect, it } from '@jest/globals';
import { userBelongsToInstitution } from './membership.js';

// Ported from Autentica_Iam_Backend, tests/unit/institution-membership.test.ts.
describe('userBelongsToInstitution (single rule)', () => {
  it('requires exactly one value equal to the institution id', () => {
    expect(
      userBelongsToInstitution(
        { attributes: { institutionId: ['dgrn'] } },
        'dgrn',
        'institutionId',
      ),
    ).toBe(true);
    expect(
      userBelongsToInstitution(
        { attributes: { institutionId: ['dgrn', 'bistp'] } },
        'dgrn',
        'institutionId',
      ),
    ).toBe(false);
    expect(
      userBelongsToInstitution(
        { attributes: { institutionId: ['bistp'] } },
        'dgrn',
        'institutionId',
      ),
    ).toBe(false);
    expect(userBelongsToInstitution({ attributes: {} }, 'dgrn', 'institutionId')).toBe(false);
    expect(
      userBelongsToInstitution({ attributes: { institutionId: [''] } }, '', 'institutionId'),
    ).toBe(false);
  });

  it('reads the configured attribute, and a user without attributes belongs to none', () => {
    expect(userBelongsToInstitution({ attributes: { company: ['dgrn'] } }, 'dgrn', 'company')).toBe(
      true,
    );
    expect(
      userBelongsToInstitution({ attributes: { company: ['dgrn'] } }, 'dgrn', 'institutionId'),
    ).toBe(false);
    expect(userBelongsToInstitution({}, 'dgrn', 'institutionId')).toBe(false);
    expect(userBelongsToInstitution({ attributes: null }, 'dgrn', 'institutionId')).toBe(false);
    expect(
      userBelongsToInstitution({ attributes: { institutionId: ['dgrn'] } }, null, 'institutionId'),
    ).toBe(false);
  });
});
