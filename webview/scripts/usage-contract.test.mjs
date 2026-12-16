import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import {
  LOCAL_AUTH_PATH,
  handlerFile,
  checkResponse,
  dashboardSlugs,
  endpointOf,
  loadContract,
  parseFieldType,
  pinnedPackage,
  runCase,
  specFile,
} from './usage-contract/contract.mjs';
import {
  comparableBody,
  createGoldensBackend,
  goldensDir,
  readGoldens,
} from './usage-contract/goldens.mjs';
import { createTokentrackerBackend, packageSpec } from './usage-contract/backends/tokentracker.mjs';

const contract = await loadContract();
const tokentrackerEnabled = process.env.TOKENTRACKER_CONTRACT === '1';
const pinned = await pinnedPackage();
const liveSpec = await packageSpec();

describe('usage contract spec', () => {
  it('has a case and a field list for every endpoint the dashboard calls', async () => {
    const endpoints = [LOCAL_AUTH_PATH, ...await dashboardSlugs()];
    const covered = new Set(contract.cases.map((testCase) => endpointOf(testCase.path)));
    for (const endpoint of endpoints) {
      assert.ok(covered.has(endpoint), `no case for ${endpoint}`);
      assert.ok(contract.fields[endpoint], `no field list for ${endpoint}`);
    }
    assert.deepEqual(Object.keys(contract.fields).sort(), [...endpoints].sort());
  });

  it('uses only known field types', () => {
    for (const fields of Object.values(contract.fields)) {
      for (const type of Object.values(fields)) assert.doesNotThrow(() => parseFieldType(type), type);
    }
  });

  it('names every required field in the spec document', async () => {
    const spec = await readFile(specFile, 'utf8');
    for (const [endpoint, fields] of Object.entries(contract.fields)) {
      assert.ok(spec.includes(endpoint), `spec does not mention ${endpoint}`);
      for (const fieldPath of Object.keys(fields)) {
        assert.ok(spec.includes(`\`${fieldPath}\``), `spec does not list ${endpoint} ${fieldPath}`);
      }
    }
  });

  it('keeps every ledger entry equal to the sum of its four token fields', () => {
    const keys = new Set();
    for (const entry of contract.ledger) {
      assert.ok(!keys.has(entry.key), `duplicate ledger key ${entry.key}`);
      keys.add(entry.key);
      assert.equal(entry.input + entry.output + entry.cacheCreation + entry.cacheRead, entry.total, entry.key);
    }
  });

  it('has goldens for the tokentracker version the plugin pins', async () => {
    const { meta, entries } = await readGoldens(goldensDir(pinned));
    assert.equal(meta.package, pinned, `goldens are not for the pin in ${handlerFile}`);
    assert.deepEqual([...entries.keys()].sort(), contract.cases.map((testCase) => testCase.id).sort());
  });

  it('uses unique case ids', () => {
    const ids = contract.cases.map((testCase) => testCase.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});

const backends = [
  {
    label: `goldens (${pinned})`,
    create: () => createGoldensBackend({ dir: goldensDir(pinned) }),
    skip: false,
    timeout: 30_000,
  },
  {
    label: `tokentracker (${liveSpec})`,
    create: () => createTokentrackerBackend({ spec: liveSpec }),
    skip: tokentrackerEnabled ? false : 'set TOKENTRACKER_CONTRACT=1 (npm run test:tokentracker)',
    timeout: 600_000,
    goldens: liveSpec === pinned ? goldensDir(pinned) : null,
  },
];

for (const definition of backends) {
  describe(`usage contract against ${definition.label}`, { skip: definition.skip }, () => {
    let backend;
    let goldens;

    before(async () => {
      backend = definition.create();
      await backend.start({ contract });
      if (definition.goldens) goldens = await readGoldens(definition.goldens);
    }, { timeout: definition.timeout });

    after(async () => {
      await backend?.stop();
    });

    for (const testCase of contract.cases) {
      it(testCase.id, async () => {
        const { request, response } = await runCase(backend, testCase);
        assert.deepEqual(checkResponse(contract, testCase, response, backend), []);
        if (goldens) {
          const golden = goldens.entries.get(testCase.id);
          assert.ok(golden, `no golden for ${testCase.id}`);
          assert.deepEqual(request, golden.request);
          assert.deepEqual(comparableBody(request.path, response.body), comparableBody(request.path, golden.body));
        }
      });
    }
  });
}
