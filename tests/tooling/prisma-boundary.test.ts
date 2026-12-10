/**
 * Proves the lint rule in eslint.config.js that keeps the Prisma client inside src/db.
 *
 * The rule is read from the real config for each path, then applied to a snippet,
 * so the test fails if the config stops covering a path or stops reporting.
 */
import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';

const projectEslint = new ESLint();

async function lintAs(filePath: string, code: string): Promise<Linter.LintMessage[]> {
  const config = (await projectEslint.calculateConfigForFile(filePath)) as {
    rules?: Record<string, Linter.RuleEntry>;
  };
  const rule = config.rules?.['no-restricted-imports'];

  const ruleOnly = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser },
        rules: rule === undefined ? {} : { 'no-restricted-imports': rule },
      },
    ],
  });
  const [result] = await ruleOnly.lintText(code, { filePath });
  return result?.messages ?? [];
}

const importsPrisma = "import { PrismaClient } from '@prisma/client';\nexport { PrismaClient };\n";

describe('Prisma boundary lint rule', () => {
  it.each([
    'src/modules/notifications/service.ts',
    'src/channels/sms/worker.ts',
    'src/server.ts',
    'tests/integration/example.int.test.ts',
  ])('reports @prisma/client imported from %s', async (filePath) => {
    const messages = await lintAs(filePath, importsPrisma);

    expect(messages).toEqual([
      expect.objectContaining({
        ruleId: 'no-restricted-imports',
        message: expect.stringContaining('Only src/db may import the Prisma client') as string,
      }),
    ]);
  });

  it('reports type-only imports and a client generated inside src/db', async () => {
    const messages = await lintAs(
      'src/modules/notifications/repository.ts',
      "import type { Notification } from '@prisma/client';\n" +
        "import { PrismaClient } from '../../db/generated/client.js';\n" +
        'export type { Notification };\nexport { PrismaClient };\n',
    );

    expect(messages.map((m) => m.ruleId)).toEqual([
      'no-restricted-imports',
      'no-restricted-imports',
    ]);
  });

  it('allows the import inside src/db', async () => {
    expect(await lintAs('src/db/client.ts', importsPrisma)).toEqual([]);
  });
});
