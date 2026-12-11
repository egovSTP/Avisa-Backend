import type { Request, RequestHandler, Response } from 'express';
import { TEST_ROLES } from '../../tests/support/auth.js';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';
import { requireAdmin, requireInstitutionManager, requireSystem, requireUser } from './guards.js';
import type { Principal } from './principal.js';

const system: Principal = {
  kind: 'system',
  systemId: 's1',
  systemName: 'govpay',
  institutionId: 'i1',
  apiKeyPrefix: 'avisa_abcdefgh',
};
const admin: Principal = {
  kind: 'user',
  userId: 'u1',
  roles: [TEST_ROLES.admin],
  institutionId: undefined,
};

function run(guard: RequestHandler, principal?: Principal): unknown {
  // Guards only read req.principal and call next.
  const req = { principal } as unknown as Request;
  const res = {} as unknown as Response;
  const state = { passed: false };
  try {
    void guard(req, res, () => {
      state.passed = true;
    });
  } catch (error) {
    return error;
  }
  return state.passed ? 'passed' : 'stuck';
}

describe('guards', () => {
  it('fail closed with 401 when no authenticator ran', () => {
    for (const guard of [
      requireSystem(),
      requireUser(),
      requireAdmin(TEST_ROLES),
      requireInstitutionManager(TEST_ROLES),
    ]) {
      expect(run(guard)).toBeInstanceOf(UnauthorizedError);
    }
  });

  it('keep systems out of user routes and users out of system routes', () => {
    expect(run(requireSystem(), system)).toBe('passed');
    expect(run(requireSystem(), admin)).toBeInstanceOf(ForbiddenError);
    expect(run(requireUser(), system)).toBeInstanceOf(ForbiddenError);
    expect(run(requireAdmin(TEST_ROLES), system)).toBeInstanceOf(ForbiddenError);
    expect(run(requireInstitutionManager(TEST_ROLES), system)).toBeInstanceOf(ForbiddenError);
  });

  it('use the configured role names', () => {
    expect(run(requireAdmin({ ...TEST_ROLES, admin: 'inic-admin' }), admin)).toBeInstanceOf(
      ForbiddenError,
    );
    expect(run(requireAdmin(TEST_ROLES), admin)).toBe('passed');
  });
});
