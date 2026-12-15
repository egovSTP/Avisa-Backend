/**
 * Writes the API definition of avisa/1.0.0 for the PDI (WSO2 API Manager) from Avisa's
 * OpenAPI document (src/http/pdi-definition.ts, docs/pdi.md):
 *
 *   npm run openapi:export
 *   npm run pdi:export -- --endpoint https://avisa-api.inic.internal \
 *     [--sandbox https://avisa-api-staging.inic.internal] [--in dist/openapi.json] \
 *     [--out dist/pdi/avisa-1.0.0.openapi.json]
 *
 * --endpoint is Avisa's address as the PDI gateway reaches it: the internal load balancer.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pdiDefinition } from '../src/http/pdi-definition.js';

const { values } = parseArgs({
  options: {
    endpoint: { type: 'string' },
    sandbox: { type: 'string' },
    in: { type: 'string', default: 'dist/openapi.json' },
    out: { type: 'string', default: 'dist/pdi/avisa-1.0.0.openapi.json' },
  },
});
if (values.endpoint === undefined || !/^https?:\/\//.test(values.endpoint)) {
  process.stderr.write('--endpoint is required: the load balancer address the PDI calls\n');
  process.exit(1);
}

const openapi = JSON.parse(readFileSync(resolve(values.in), 'utf8')) as Record<string, unknown>;
const definition = pdiDefinition(openapi, {
  productionEndpoint: values.endpoint,
  ...(values.sandbox === undefined ? {} : { sandboxEndpoint: values.sandbox }),
});
const target = resolve(values.out);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(definition, null, 2)}\n`);
process.stdout.write(
  `avisa/1.0.0 with ${String(Object.keys(definition.paths as object).length)} path(s) written to ${target}\n`,
);
