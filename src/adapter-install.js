import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ADAPTER_SOURCE = path.resolve(here, '..', 'adapters', 'ao3', 'page.js');
export const DEFAULT_ADAPTER_TARGET = path.join(os.homedir(), '.opencli', 'clis', 'ao3', 'page.js');

/**
 * Copy the private OpenCLI adapter into ~/.opencli/clis/ao3/page.js.
 * Idempotent: returns changed=false when the installed file already matches.
 */
export async function installAdapter({ targetPath = DEFAULT_ADAPTER_TARGET, sourcePath = ADAPTER_SOURCE } = {}) {
  const content = await fs.readFile(sourcePath, 'utf8');
  let existing = null;
  try {
    existing = await fs.readFile(targetPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing === content) {
    return { targetPath, changed: false };
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, targetPath);
  return { targetPath, changed: true };
}
