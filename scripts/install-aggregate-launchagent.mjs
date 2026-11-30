import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const provider = 'openrouter';
const minute = 7;
if (process.platform !== 'darwin' || process.argv[2] !== provider
    || process.argv.length !== 3 || process.getuid() === 0) {
    throw new Error('Install for openrouter as a macOS user.');
}
process.umask(0o077);

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const service = 'com.leask.codestats.' + provider + '-sync';
const worker = join(project, 'bin', provider + '-sync.mjs');
await access(worker, constants.R_OK);

const privateDirectory = async path => {
    await mkdir(path, { mode: 0o700, recursive: true });
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
        throw new Error('A private, user-owned CodeStats directory is required.');
    }
};
const privateFile = async path => {
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND
        | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid()) throw new Error();
        await file.chmod(0o600);
    } finally {
        await file.close();
    }
};

const settings = join(home, 'Library/Application Support/CodeStats',
    provider + '-sync.json');
const info = await lstat(settings);
if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('A private, user-owned aggregate sync configuration is required.');
}
const logs = join(home, 'Library/Logs/CodeStats');
const cache = join(home, 'Library/Caches/CodeStats');
await privateDirectory(logs);
await privateDirectory(cache);
const lock = join(cache, provider + '-sync.lock');
const stdout = join(logs, provider + '-sync.log');
const stderr = join(logs, provider + '-sync-error.log');
for (const path of [lock, stdout, stderr]) await privateFile(path);

const domain = 'gui/' + process.getuid();
const target = domain + '/' + service;
const launchctl = (...args) => spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
const existing = launchctl('print', target);
if (existing.status === 0 && /state = running/.test(existing.stdout)) {
    throw new Error('This sync is running. Let it finish before reinstalling.');
}
let node = process.execPath;
const stableNode = '/opt/homebrew/bin/node';
try {
    if (await realpath(stableNode) === await realpath(node)) {
        node = stableNode;
    }
} catch { /* Other Node installations use their explicit executable. */ }
const config = {
    Label: service,
    ProgramArguments: ['/usr/bin/lockf', '-k', '-s', '-t', '0', lock,
        node, worker],
    WorkingDirectory: project,
    EnvironmentVariables: { HOME: home },
    StartCalendarInterval: { Minute: minute },
    RunAtLoad: true,
    KeepAlive: false,
    ProcessType: 'Background',
    LowPriorityIO: true,
    Umask: 0o077,
    StandardOutPath: stdout,
    StandardErrorPath: stderr,
};

const plist = spawnSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'],
    { input: JSON.stringify(config), encoding: 'utf8' });
if (plist.status !== 0) throw new Error('LaunchAgent property list could not be created.');

const directory = join(home, 'Library/LaunchAgents');
await mkdir(directory, { recursive: true });
const filename = join(directory, service + '.plist');
try {
    const file = await lstat(filename);
    if (!file.isFile() || file.uid !== process.getuid()) {
        throw new Error('Unexpected LaunchAgent file owner or type.');
    }
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}
await writeFile(filename, plist.stdout, { mode: 0o600, flag: 'w' });
await chmod(filename, 0o600);
if ((existing.status === 0 && launchctl('bootout', target).status !== 0)
    || launchctl('enable', target).status !== 0
    || launchctl('bootstrap', domain, filename).status !== 0) {
    throw new Error('Could not activate the CodeStats LaunchAgent.');
}
console.log(JSON.stringify({ service, minute, filename }));
