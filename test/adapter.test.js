import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = await fs.readFile(path.join(here, '..', 'adapters', 'ao3', 'page.js'), 'utf8');

test('ao3 opencli adapter disables implicit COOKIE domain pre-navigation', () => {
  // OpenCLI expands COOKIE + domain into navigateBefore = https://domain.
  // AO3Reader performs its own page.goto in func; without navigateBefore:false
  // each fetch would make an extra AO3 homepage request outside the rate limiter.
  assert.match(source, /navigateBefore:\s*false/);
  assert.match(source, /browser:\s*true/);
  assert.match(source, /strategy:\s*Strategy\.COOKIE/);
  assert.match(source, /columns:\s*\['url', 'title', 'html'\]/);
  assert.match(source, /name:\s*'page'/);
  assert.match(source, /site:\s*'ao3'/);
  assert.doesNotMatch(source, /web read/);
  // Only single work URLs are accepted.
  assert.match(source, /\/works\\\/\(\\d\+\)/);
});
