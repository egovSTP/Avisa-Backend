import { maskName } from './service.js';

describe('maskName', () => {
  it('keeps the first letter of each name and hides the rest', () => {
    expect(maskName({ firstName: 'Ana Maria', lastName: 'Costa' })).toBe('A** M**** C****');
  });

  it('hides at least two letters, so a short name does not show its length', () => {
    expect(maskName({ firstName: 'Zé', lastName: 'Bo' })).toBe('Z** B**');
  });

  it('counts accented letters as one', () => {
    expect(maskName({ firstName: 'Ângela', lastName: null })).toBe('Â*****');
  });

  it('is null without a name', () => {
    expect(maskName({ firstName: null, lastName: '  ' })).toBeNull();
  });
});
