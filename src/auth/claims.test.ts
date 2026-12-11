import { readClaim, readString, readStrings } from './claims.js';

const payload = {
  'http://wso2.org/claims/applicationUUId': 'app-1',
  realm_access: { roles: ['a', 'b'] },
  resource_access: { avisa: { roles: ['b', 'c'] } },
  role: 'single',
  empty: '  ',
};

describe('claims', () => {
  it('reads a claim whose name has dots as it is, before trying a path', () => {
    expect(readClaim(payload, 'http://wso2.org/claims/applicationUUId')).toBe('app-1');
    expect(readClaim(payload, 'realm_access.roles')).toEqual(['a', 'b']);
    expect(readClaim(payload, 'realm_access.nothing.here')).toBeUndefined();
  });

  it('takes the first non-empty string', () => {
    expect(readString(payload, ['empty', 'missing', 'role'])).toBe('single');
    expect(readString(payload, ['realm_access'])).toBeUndefined();
  });

  it('merges arrays and single strings without duplicates', () => {
    expect(
      readStrings(payload, ['realm_access.roles', 'resource_access.avisa.roles', 'role']),
    ).toEqual(['a', 'b', 'c', 'single']);
  });

  it('does not walk into the prototype', () => {
    expect(readClaim(payload, 'role.length')).toBeUndefined();
    expect(readClaim(payload, '__proto__')).toBeUndefined();
  });
});
