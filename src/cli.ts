#!/usr/bin/env node
const [major = 0, minor = 0] = process.versions.node.split('.').map((part) => Number.parseInt(part, 10) || 0);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(
    `Straddle Wizard requires Node.js 22.18 or later (found ${process.versions.node}). Upgrade Node.js and try again.\n`,
  );
  process.exit(1);
}
// Static imports are hoisted before module code runs, so load the CLI after checking Node.
await import('./cli-main.ts');
