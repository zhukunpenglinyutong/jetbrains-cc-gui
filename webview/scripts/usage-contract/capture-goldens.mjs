import { checkResponse, loadContract, runCase } from './contract.mjs';
import { goldensDir, normalizeBody, writeGoldens } from './goldens.mjs';
import { createTokentrackerBackend, packageSpec } from './backends/tokentracker.mjs';

const contract = await loadContract();
const spec = await packageSpec();
const backend = createTokentrackerBackend({ spec });
const started = Date.now();

try {
  await backend.start({ contract });
  const entries = [];
  const failures = [];
  for (const testCase of contract.cases) {
    const { request, response } = await runCase(backend, testCase);
    const errors = checkResponse(contract, testCase, response, backend);
    if (errors.length) failures.push(`${testCase.id}:\n  ${errors.join('\n  ')}`);
    entries.push({
      id: testCase.id,
      request,
      status: response.status,
      body: normalizeBody(request.path, response.body),
    });
  }
  if (failures.length) {
    console.error(`${spec} disagrees with the contract; goldens not written.\n${failures.join('\n')}`);
    process.exitCode = 1;
  } else {
    const dir = goldensDir(spec);
    await writeGoldens(dir, {
      meta: { package: spec, now: contract.now, projects: backend.projectKeys() },
      entries,
    });
    console.log(`wrote ${entries.length} goldens to ${dir} in ${Math.round((Date.now() - started) / 1000)} s`);
  }
} finally {
  await backend.stop();
}
