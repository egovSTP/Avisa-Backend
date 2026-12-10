/**
 * The OpenAPI 3.1 document, generated from the same zod schemas that validate requests.
 * Each feature registers its paths on the registry when it is mounted (app.ts).
 */
import { readFileSync } from 'node:fs';
import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { problemSchema } from './problem.js';

export type { OpenAPIRegistry };

export function createOpenApiRegistry(): OpenAPIRegistry {
  const registry = new OpenAPIRegistry();
  registry.register('Problem', problemSchema);
  return registry;
}

function packageVersion(): string {
  // src/http and dist/http are both two levels below package.json.
  const file = new URL('../../package.json', import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

export function buildOpenApiDocument(
  registry: OpenAPIRegistry,
): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Avisa',
      version: packageVersion(),
      description:
        'Serviço de notificações do Governo de São Tomé e Príncipe (SMS, email e na aplicação). ' +
        'Publicado no PDI; os erros seguem o RFC 9457 (application/problem+json).',
    },
  });
}

/** Content of an error response in the document. */
export const problemResponse = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: problemSchema } },
});
