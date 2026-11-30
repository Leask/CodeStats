import { build } from 'esbuild';
import { chmod, mkdir } from 'node:fs/promises';

await mkdir('bin', { recursive: true });
await build({
    entryPoints: ['scripts/local-sync.mjs'],
    outfile: 'bin/local-sync.mjs',
    bundle: true,
    format: 'esm',
    platform: 'node',
    mainFields: ['module', 'main'],
    target: 'node26',
    banner: { js: '#!/usr/bin/env node' },
});
await chmod('bin/local-sync.mjs', 0o700);
