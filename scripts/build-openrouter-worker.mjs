import { build } from 'esbuild';
import { chmod, mkdir } from 'node:fs/promises';

await mkdir('bin', { recursive: true });
await build({
    entryPoints: ['scripts/openrouter-sync-worker.mjs'],
    outfile: 'bin/openrouter-sync.mjs',
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node26',
});
await chmod('bin/openrouter-sync.mjs', 0o700);
