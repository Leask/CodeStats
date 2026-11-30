import { build } from 'esbuild';
import { chmod, mkdir } from 'node:fs/promises';

await mkdir('bin', { recursive: true });
await build({
    entryPoints: ['scripts/github-private-sync-worker.mjs'],
    outfile: 'bin/github-private-sync.mjs',
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node26',
});
await chmod('bin/github-private-sync.mjs', 0o700);
