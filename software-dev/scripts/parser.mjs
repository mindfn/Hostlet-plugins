// Only the standalone parser and its license ship. Projects never supply executable dependencies.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const parser = createRequire(import.meta.url).resolve('@babel/parser');
mkdirSync('vendor', { recursive: true });
copyFileSync(parser, 'vendor/parser.cjs');
copyFileSync(join(dirname(parser), '..', 'LICENSE'), 'vendor/LICENSE');
