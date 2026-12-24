import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { eventually, World } from './play';
import { tests } from './tests';

/** Waits until VS Code sees changes of files. This takes some time after the start. */
async function watching(): Promise<void> {
  const probe = path.join(process.env.CLAUDE_PROJECT_DIR!, 'probe');
  const watcher = vscode.workspace.createFileSystemWatcher('**/probe');
  let seen = false;
  watcher.onDidCreate(() => (seen = true));
  watcher.onDidChange(() => (seen = true));
  await eventually(() => {
    fs.writeFileSync(probe, `${Date.now()}`);
    assert.ok(seen, 'VS Code does not see changes of files');
  });
  watcher.dispose();
}

/** Fails after 20 seconds, so that a command that waits forever does not stop the tests. */
function limit(): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('The test took too long.')), 20_000));
}

/** Runs one part of the tests. VS Code calls this. */
export async function run(): Promise<void> {
  const [part, parts] = process.env.RV_PART!.split('/').map(Number);
  const results = path.join(process.env.RV_DIR!, 'results.txt');
  const mine = tests.filter(([name]) => name.includes(process.env.RV_FILTER ?? '')).filter((_, i) => i % parts === part);
  fs.writeFileSync(results, '');
  await watching();
  for (const [name, test] of mine) {
    const world = new World();
    try {
      await world.reset();
      await Promise.race([test(world), limit()]);
      fs.appendFileSync(results, `ok   ${name}\n`);
    } catch (error) {
      fs.appendFileSync(results, `FAIL ${name}\n${(error as Error).stack}\nThe messages: ${JSON.stringify(world.messages)}\n`);
    } finally {
      await world.clean();
    }
  }
  fs.appendFileSync(results, 'done\n');
}
