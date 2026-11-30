import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalSyncSettings } from './codex-sync-token.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const label = 'com.leask.codestats.sync';

async function privateDirectory(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const file = await lstat(path);
    if (!file.isDirectory() || file.isSymbolicLink()
        || file.uid !== process.getuid() || file.mode & 0o077) {
        throw new Error('An owned private log/cache directory is required.');
    }
}

async function privateFile(path) {
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND
        | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid()) throw new Error();
        await file.chmod(0o600);
    } finally { await file.close(); }
}

function launchctl(args) {
    const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('The user LaunchAgent could not be configured.');
}

async function install() {
    process.umask(0o077);
    if (process.platform !== 'darwin' || process.getuid() === 0) {
        throw new Error('Install as the signed-in macOS user, without sudo.');
    }
    if (process.argv.length !== 2) throw new Error('This installer takes no arguments.');
    const { origin } = await readLocalSyncSettings(join(project, '.data'));
    const worker = join(project, 'bin/local-sync.mjs');
    await access(worker, constants.R_OK);
    let node = process.execPath;
    const stableNode = '/opt/homebrew/bin/node';
    try {
        if (await realpath(stableNode) === await realpath(process.execPath)) {
            node = stableNode;
        }
    } catch { /* Non-Homebrew installations keep their explicit executable. */ }
    const home = homedir();
    const logs = join(home, 'Library/Logs/CodeStats');
    const cache = join(home, 'Library/Caches/CodeStats');
    await privateDirectory(logs);
    await privateDirectory(cache);
    const lock = join(cache, 'sync.lock');
    const stdout = join(logs, 'sync.log');
    const stderr = join(logs, 'sync-error.log');
    for (const path of [lock, stdout, stderr]) await privateFile(path);
    const directory = join(home, 'Library/LaunchAgents');
    await mkdir(directory, { recursive: true });
    const filename = join(directory, label + '.plist');
    const target = `gui/${process.getuid()}/${label}`;
    const existing = spawnSync('/bin/launchctl', ['print', target], { encoding: 'utf8' });
    if (existing.status === 0 && /state = running/.test(existing.stdout)) {
        throw new Error('The existing sync is running; let it finish before reinstalling.');
    }
    const configuration = {
        Label: label,
        ProgramArguments: ['/usr/bin/lockf', '-k', '-s', '-t', '0', lock,
            node, worker],
        WorkingDirectory: project,
        EnvironmentVariables: {
            HOME: home,
            PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
            CODEX_HOME: process.env.CODEX_HOME || join(home, '.codex'),
        },
        StartCalendarInterval: { Minute: 0 },
        RunAtLoad: true,
        KeepAlive: false,
        ProcessType: 'Background',
        LowPriorityIO: true,
        AbandonProcessGroup: false,
        Umask: 0o077,
        StandardOutPath: stdout,
        StandardErrorPath: stderr,
    };
    const plist = spawnSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
        input: JSON.stringify(configuration), encoding: 'utf8',
    });
    if (plist.status !== 0) throw new Error('LaunchAgent property-list validation failed.');
    try {
        const info = await lstat(filename);
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid()) {
            throw new Error('The LaunchAgent file has an unexpected owner or type.');
        }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await writeFile(filename, plist.stdout, { mode: 0o600 });
    await chmod(filename, 0o600);
    if (existing.status === 0) launchctl(['bootout', target]);
    launchctl(['enable', target]);
    launchctl(['bootstrap', `gui/${process.getuid()}`, filename]);
    console.log(JSON.stringify({ label, plist: filename,
        schedule: 'hourly at minute 00; one catch-up after sleep',
        keepAlive: false, origin, stdout, stderr }));
}

try { await install(); }
catch {
    console.error('CodeStats LaunchAgent installation failed.');
    process.exitCode = 1;
}
