import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const resourcesDir = path.join(repoRoot, 'src/test/resources/usage');
export const corpusDir = path.join(resourcesDir, 'corpus');
export const goldensRoot = path.join(resourcesDir, 'goldens');
export const specFile = path.join(repoRoot, 'docs/feat/usage-tracking.md');
export const dashboardApiFile = path.join(
  repoRoot,
  'webview/src/components/UsageStatistics/tokentracker-dashboard/lib/api.ts',
);

export const handlerFile = path.join(
  repoRoot,
  'src/main/java/com/github/claudecodegui/handler/TokenTrackerHandler.java',
);

export const LOCAL_AUTH_PATH = '/api/local-auth';

export async function pinnedPackage() {
  const source = await readFile(handlerFile, 'utf8');
  const match = /TT_CLI_PACKAGE\s*=\s*"(tokentracker-cli@[^"]+)"/.exec(source);
  if (!match) throw new Error('TT_CLI_PACKAGE not found in TokenTrackerHandler.java');
  return match[1];
}
export const LOCAL_AUTH_HEADER = 'x-tokentracker-local-auth';

export async function loadContract() {
  return JSON.parse(await readFile(path.join(resourcesDir, 'contract.json'), 'utf8'));
}

export async function dashboardSlugs() {
  const source = await readFile(dashboardApiFile, 'utf8');
  const block = /const PATHS = \{([^}]*)\}/.exec(source);
  if (!block) throw new Error('PATHS not found in api.ts');
  return [...block[1].matchAll(/:\s*"(tokentracker-[a-z-]+)"/g)].map((m) => m[1]);
}

export function endpointOf(requestPath) {
  if (requestPath === LOCAL_AUTH_PATH) return LOCAL_AUTH_PATH;
  return requestPath.replace(/^\/functions\//, '');
}

const PROJECT_PLACEHOLDER = /^\{project:([a-z0-9-]+)\}$/;

export function resolvePlaceholder(value, backend) {
  if (typeof value !== 'string') return value;
  const match = PROJECT_PLACEHOLDER.exec(value);
  return match ? backend.projectKey(match[1]) : value;
}

export function resolveRequest(testCase, backend) {
  const query = Object.fromEntries(
    Object.entries(testCase.query ?? {}).map(([key, value]) => [key, resolvePlaceholder(value, backend)]),
  );
  const request = { method: testCase.method, path: testCase.path, query };
  if (testCase.body !== undefined) request.body = testCase.body;
  return request;
}

export async function runCase(backend, testCase) {
  const request = resolveRequest(testCase, backend);
  const headers = {};
  if (testCase.auth) {
    const auth = await backend.request({ method: 'GET', path: LOCAL_AUTH_PATH, query: {}, headers: {} });
    headers[LOCAL_AUTH_HEADER] = auth?.body?.token;
  }
  if (request.body !== undefined) headers['content-type'] = 'application/json';
  const response = await backend.request({ ...request, headers });
  return { request, response };
}

function splitPath(fieldPath) {
  return fieldPath.split('.').map((segment) => {
    const name = segment.replace(/(\[\])+$/, '');
    const depth = (segment.length - name.length) / 2;
    return { name, depth };
  });
}

export function select(root, fieldPath) {
  let items = [{ value: root, element: false }];
  for (const { name, depth } of splitPath(fieldPath)) {
    const next = [];
    for (const item of items) {
      if (item.value === null && item.element) continue;
      let current = [{ value: name ? item.value?.[name] : item.value, element: false }];
      for (let level = 0; level < depth; level += 1) {
        current = current.flatMap((entry) => {
          if (entry.value === undefined) return [];
          if (Array.isArray(entry.value)) return entry.value.map((value) => ({ value, element: true }));
          return [{ value: Symbol.for('not-an-array'), element: false }];
        });
      }
      next.push(...current);
    }
    items = next;
  }
  return items.map((item) => item.value);
}

export function getPath(root, fieldPath) {
  return fieldPath.split('.').reduce((value, key) => (value == null ? undefined : value[key]), root);
}

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  numeric: (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  null: (v) => v === null,
  date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
  month: (v) => typeof v === 'string' && /^\d{4}-\d{2}$/.test(v),
  hour: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(v),
};

export function parseFieldType(spec) {
  const optional = spec.endsWith('?');
  const types = (optional ? spec.slice(0, -1) : spec).split('|');
  for (const type of types) {
    if (!TYPE_CHECKS[type]) throw new Error(`unknown field type ${type} in ${spec}`);
  }
  return { optional, types };
}

export function checkFields(fields, body) {
  const errors = [];
  for (const [fieldPath, spec] of Object.entries(fields ?? {})) {
    const { optional, types } = parseFieldType(spec);
    for (const value of select(body, fieldPath)) {
      if (value === undefined && optional) continue;
      if (!types.some((type) => TYPE_CHECKS[type](value))) {
        errors.push(`${fieldPath}: expected ${spec}, got ${typeof value === 'symbol' ? 'a non-array' : JSON.stringify(value)}`);
        break;
      }
    }
  }
  return errors;
}

function sameValue(actual, expected) {
  if (typeof expected === 'number') return Number(actual) === expected;
  return actual === expected;
}

function checkValues(values, body) {
  const errors = [];
  for (const [fieldPath, expected] of Object.entries(values ?? {})) {
    const actual = getPath(body, fieldPath);
    if (!sameValue(actual, expected)) {
      errors.push(`${fieldPath}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  return errors;
}

function checkRows(spec, body, backend) {
  const errors = [];
  const label = `${spec.array} by ${spec.key}`;
  const byKey = new Map();
  for (const row of select(body, spec.array)) {
    if (row === null || typeof row !== 'object') continue;
    const key = String(getPath(row, spec.key));
    if (byKey.has(key)) errors.push(`${label}: duplicate row ${key}`);
    byKey.set(key, row);
  }
  const expected = new Map(
    Object.entries(spec.rows).map(([key, fields]) => [String(resolvePlaceholder(key, backend)), fields]),
  );
  for (const [key, row] of byKey) {
    if (Number(getPath(row, spec.measure)) > 0 && !expected.has(key)) {
      errors.push(`${label}: unexpected row ${key} with ${spec.measure}=${getPath(row, spec.measure)}`);
    }
  }
  for (const [key, fields] of expected) {
    const row = byKey.get(key);
    if (!row) {
      errors.push(`${label}: missing row ${key}`);
      continue;
    }
    for (const error of checkValues(fields, row)) errors.push(`${label} ${key} ${error}`);
  }
  return errors;
}

export function checkResponse(contract, testCase, response, backend) {
  const errors = [];
  if (response?.status !== 200) errors.push(`status: expected 200, got ${response?.status}`);
  const body = response?.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    errors.push(`body: expected a JSON object, got ${JSON.stringify(body)}`);
    return errors;
  }
  errors.push(...checkFields(contract.fields[endpointOf(testCase.path)], body));
  errors.push(...checkValues(testCase.expect?.values, body));
  for (const spec of testCase.expect?.rows ?? []) errors.push(...checkRows(spec, body, backend));
  return errors;
}
