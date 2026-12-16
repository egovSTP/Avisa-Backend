/**
 * Finding a person by e-mail for a dashboard send (T9.1, ADR 0011): exact match through
 * the Keycloak Admin API client of ADR 0010, never a search. The answer is their
 * Autentica id and a masked name to confirm ("A** C****"); never the address, the full
 * name or anything else Autentica holds. An admin finds anyone; an institution manager
 * only the people of their institution, by Autentica's rule (groups/membership.ts): anyone
 * else is "not found", with no hint that the address has an account.
 *
 * Each lookup counts against a per-person hourly limit (people_lookups), found or not:
 * the lookup must not become a way to check which addresses have an account. The log
 * line says who looked and whether someone was found; never the address.
 */
import type pg from 'pg';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import { isAdmin, type AdminActor } from '../admin/access.js';
import { userBelongsToInstitution } from '../groups/membership.js';
import {
  KeycloakAdminError,
  type KeycloakPeopleApi,
  type KeycloakPerson,
} from '../groups/keycloak-admin.js';
import { recordLookup } from './repository.js';

export interface FoundPerson {
  /** The Autentica id (sub): recipient.userId. */
  userId: string;
  /** Each name's first letter, the rest hidden; null when Autentica has no name. */
  maskedName: string | null;
}

export interface PeopleService {
  findByEmail(actor: AdminActor, email: string): Promise<FoundPerson>;
}

export interface PeopleServiceDeps {
  pool: pg.Pool;
  /** Null when AUTENTICA_ADMIN_CLIENT_ID is not set: every lookup is a 503. */
  directory: KeycloakPeopleApi | null;
  /** Lookups per person per hour (PEOPLE_LOOKUP_HOURLY_LIMIT). */
  hourlyLimit: number;
  /** The Keycloak user attribute with the institution id (AUTENTICA_INSTITUTION_ATTRIBUTE). */
  institutionAttribute: string;
  logger: Logger;
}

/** "Ana Maria Costa" -> "A** M**** C****": enough to confirm, not to learn the name. */
export function maskName(person: Pick<KeycloakPerson, 'firstName' | 'lastName'>): string | null {
  const words = [person.firstName, person.lastName]
    .filter((part): part is string => part !== null)
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  if (words.length === 0) return null;
  return words
    .map((word) => {
      const [first = '', ...rest] = Array.from(word);
      return `${first.toLocaleUpperCase('pt-PT')}${'*'.repeat(Math.max(rest.length, 2))}`;
    })
    .join(' ');
}

export function peopleService(deps: PeopleServiceDeps): PeopleService {
  return {
    async findByEmail(actor, email) {
      const { directory } = deps;
      if (directory === null) {
        throw new ServiceUnavailableError(
          'A procura de pessoas não está configurada neste Avisa: falta a ligação ao Autentica.',
        );
      }
      const allowance = await recordLookup(deps.pool, actor.sub, deps.hourlyLimit);
      if (!allowance.allowed) {
        deps.logger.warn('person lookup refused: hourly limit', { actor: actor.sub });
        throw new TooManyRequestsError(
          `Já fez ${String(deps.hourlyLimit)} procuras de pessoas na última hora. Tente de ` +
            `novo dentro de ${String(Math.ceil(allowance.retryAfterSeconds / 60))} minuto(s).`,
          {
            headers: { 'Retry-After': String(allowance.retryAfterSeconds) },
            extensions: { retryAfter: allowance.retryAfterSeconds },
          },
        );
      }

      let found: KeycloakPerson[];
      try {
        found = await directory.usersByEmail(email);
      } catch (error) {
        if (!(error instanceof KeycloakAdminError)) throw error;
        deps.logger.warn('person lookup failed', { actor: actor.sub, reason: error.reason });
        throw new ServiceUnavailableError(
          'Não foi possível consultar o Autentica. Tente de novo dentro de momentos.',
          { cause: error },
        );
      }
      const visible = found.filter(
        (person) =>
          person.enabled &&
          (isAdmin(actor) ||
            userBelongsToInstitution(person, actor.institutionId, deps.institutionAttribute)),
      );
      deps.logger.info('person lookup', { actor: actor.sub, found: visible.length });
      const [person, ...others] = visible;
      if (person === undefined) {
        throw new NotFoundError('Não há nenhuma pessoa ativa no Autentica com este e-mail.');
      }
      if (others.length > 0) {
        throw new ConflictError(
          'Há mais de uma pessoa no Autentica com este e-mail: não é possível escolher. ' +
            'Contacte a administração do Autentica.',
        );
      }
      return { userId: person.id, maskedName: maskName(person) };
    },
  };
}
