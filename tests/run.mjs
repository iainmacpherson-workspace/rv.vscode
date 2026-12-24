// Runs the tests: npm test [-- part of a name]
// VSCODE_VERSION selects the version of VS Code, for example 1.90.0.
// The tests run in several VS Codes at the same time. Each has its own project
// and state folder.
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { execFileSync, spawn } from 'node:child_process';
import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PARTS = 4; // Linux limits the number of file watchers
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Returns the path of rv, from RV or from the PATH. */
function findRv() {
  if (process.env.RV) {
    return path.resolve(process.env.RV);
  }
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['rv'], { encoding: 'utf8' }).split('\n')[0].trim();
  } catch {
    console.error('rv is not in the PATH. Set RV to the path of the program.');
    process.exit(1);
  }
}

/** Runs one part of the tests and returns whether they passed. */
async function runPart(vscode, rv, part) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-')));
  const project = path.join(dir, 'project');
  const user = path.join(dir, 'user');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(user, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(user, 'User', 'settings.json'),
    JSON.stringify({ 'rv.path': rv, 'files.trimTrailingWhitespace': true, 'files.enableTrash': false, 'git.enabled': false }),
  );
  try {
    const args = [
      project,
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${path.join(root, 'dist', 'tests.js')}`,
      `--user-data-dir=${user}`,
      `--extensions-dir=${path.join(dir, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--no-sandbox',
    ];
    const env = {
      ...process.env,
      RV: rv,
      RV_DIR: dir,
      RV_PART: `${part}/${PARTS}`,
      RV_FILTER: process.argv[2] ?? '',
      XDG_STATE_HOME: path.join(dir, 'state'),
      LocalAppData: path.join(dir, 'state'),
      CLAUDE_CONFIG_DIR: dir,
      CLAUDE_PROJECT_DIR: project,
    };
    await new Promise((resolve) => spawn(vscode, args, { env, stdio: process.env.RV_DEBUG ? 'inherit' : 'ignore' }).once('exit', resolve));
    const file = path.join(dir, 'results.txt');
    const results = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/^done\n/m) : [''];
    const complete = results.length > 1; // VS Code can end in the middle of a test
    process.stdout.write(results[0] + (complete ? '' : 'FAIL VS Code ended before the tests.\n'));
    return complete && !/^FAIL/m.test(results[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rv = findRv();
await build({
  entryPoints: [path.join(root, 'tests', 'main.ts')],
  bundle: true,
  platform: 'node',
  external: ['vscode'],
  outfile: path.join(root, 'dist', 'tests.js'),
});
const vscode = await downloadAndUnzipVSCode({ version: process.env.VSCODE_VERSION ?? 'stable', extensionDevelopmentPath: root });
const passed = await Promise.all(Array.from({ length: PARTS }, (_, part) => runPart(vscode, rv, part)));
process.exit(passed.every(Boolean) ? 0 : 1);
