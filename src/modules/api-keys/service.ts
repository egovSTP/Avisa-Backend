/**
 * Issuing, listing and revoking system API keys. Used by the CLI (src/cli/api-keys.ts)
 * until the admin API (T4.1) exposes the same operations.
 */
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import { generateApiKey } from './keys.js';
import type { ApiKeyRepository, ApiKeySummary } from './repository.js';

export interface IssuedApiKey extends ApiKeySummary {
  /** The key itself. Shown once: Avisa keeps only its hash. */
  key: string;
  systemName: string;
}

export interface IssueRequest {
  systemName: string;
  label: string;
  expiresAt?: Date;
}

export function apiKeyService(repository: ApiKeyRepository, now: () => Date = () => new Date()) {
  async function systemNamed(name: string) {
    const system = await repository.findSystemByName(name);
    if (system === null) throw new NotFoundError(`Não existe nenhum sistema "${name}".`);
    return system;
  }

  return {
    async issue(request: IssueRequest): Promise<IssuedApiKey> {
      const label = request.label.trim();
      if (label.length < 1 || label.length > 100) {
        throw new ValidationError([
          { pointer: '/label', detail: 'Indique uma descrição de 1 a 100 caracteres.' },
        ]);
      }
      if (request.expiresAt !== undefined && request.expiresAt <= now()) {
        throw new ValidationError([
          { pointer: '/expiresAt', detail: 'A data de validade tem de ser no futuro.' },
        ]);
      }
      const system = await systemNamed(request.systemName);
      if (system.status === 'retired') {
        throw new ConflictError(
          `O sistema "${system.name}" foi retirado: não recebe chaves novas.`,
        );
      }
      const generated = generateApiKey();
      const stored = await repository.insert({
        systemId: system.id,
        prefix: generated.prefix,
        hash: generated.hash,
        label,
        expiresAt: request.expiresAt ?? null,
      });
      return { ...stored, key: generated.key, systemName: system.name };
    },

    async list(systemName: string): Promise<ApiKeySummary[]> {
      const system = await systemNamed(systemName);
      return repository.listForSystem(system.id);
    },

    async revoke(prefix: string): Promise<void> {
      if (!(await repository.revoke(prefix))) {
        throw new NotFoundError(`Não existe nenhuma chave ativa com o prefixo "${prefix}".`);
      }
    },
  };
}

export type ApiKeyService = ReturnType<typeof apiKeyService>;
