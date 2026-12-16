import { actorFor, isAdmin, scopeOf } from './access.js';
import { changes } from './audit.js';

const roles = { admin: 'avisa-admin', institutionManager: 'avisa-institution-manager' };
const extra = { email: null, name: null, requestId: 'req-1' };

describe('actorFor', () => {
  it('makes an admin, who sees every institution', () => {
    const actor = actorFor(
      {
        userId: 'u1',
        roles: ['avisa-admin', 'avisa-institution-manager'],
        institutionId: 'inst-a',
      },
      roles,
      extra,
    );
    expect(actor).toMatchObject({ sub: 'u1', profile: 'admin', institutionId: null });
    expect(actor !== undefined && isAdmin(actor)).toBe(true);
    expect(actor === undefined ? undefined : scopeOf(actor)).toEqual({ institutionId: null });
  });

  it('makes a manager scoped to their institution', () => {
    const actor = actorFor(
      { userId: 'u2', roles: ['avisa-institution-manager'], institutionId: 'inst-a' },
      roles,
      extra,
    );
    expect(actor).toMatchObject({ profile: 'institution-manager', institutionId: 'inst-a' });
    expect(actor !== undefined && isAdmin(actor)).toBe(false);
    expect(actor === undefined ? undefined : scopeOf(actor)).toEqual({ institutionId: 'inst-a' });
  });

  it('refuses a manager without an institution, and anyone without either role', () => {
    expect(
      actorFor(
        { userId: 'u3', roles: ['avisa-institution-manager'], institutionId: undefined },
        roles,
        extra,
      ),
    ).toBeUndefined();
    expect(
      actorFor({ userId: 'u4', roles: ['other'], institutionId: 'inst-a' }, roles, extra),
    ).toBeUndefined();
  });
});

describe('changes', () => {
  it('keeps only the fields written with a different value', () => {
    expect(
      changes(
        { name: 'A', limit: 10, url: null, at: new Date('2026-01-01T00:00:00Z') },
        { name: 'A', limit: 20, url: undefined, at: new Date('2026-01-02T00:00:00Z') },
      ),
    ).toEqual({
      limit: { from: 10, to: 20 },
      at: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' },
    });
  });

  it('records a creation from null', () => {
    expect(changes(null, { name: 'A', limit: null })).toEqual({ name: { from: null, to: 'A' } });
  });
});
