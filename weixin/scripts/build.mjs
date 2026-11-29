import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/weixin', { recursive: true });
mkdirSync('dist/shared', { recursive: true });
cpSync('index.ts', 'dist/weixin/index.ts');
cpSync('src', 'dist/weixin/src', { recursive: true });
cpSync('../shared/im-routing.mts', 'dist/shared/im-routing.mts');
