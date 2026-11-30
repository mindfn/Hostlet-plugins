import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.platform === 'darwin') {
  const source = fileURLToPath(new URL('./apple-speech.swift', import.meta.url));
  for (const [name, target] of [['arm64', 'arm64'], ['x64', 'x86_64']]) {
    const out = fileURLToPath(new URL('./apple-speech-' + name, import.meta.url));
    execFileSync('/usr/bin/swiftc', ['-O', '-target', target + '-apple-macosx26.0', source, '-o', out], { stdio: 'inherit' });
  }
}
