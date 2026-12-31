#!/usr/bin/env node
import { installAdapter } from '../src/adapter-install.js';

try {
  const result = await installAdapter();
  console.log(
    result.changed
      ? `Installed OpenCLI adapter: ${result.targetPath}`
      : `OpenCLI adapter already up to date: ${result.targetPath}`,
  );
  console.log('Validate with: opencli validate ao3');
} catch (error) {
  console.error(`Failed to install OpenCLI adapter: ${error.message}`);
  process.exitCode = 1;
}
