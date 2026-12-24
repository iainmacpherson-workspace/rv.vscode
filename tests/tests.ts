import * as assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Review } from '../src/review';
import { eventually, Hook, World } from './play';

const BEFORE = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
const AFTER = 'one\nTWO\nthree\nfour\nFIVE\nsix\nseven\n';

/** The user has a.txt open, and the agent changed two lines of it. */
async function reviewing(w: World): Promise<Hook> {
  w.write('a.txt', BEFORE);
  await w.opens('a.txt');
  return w.agentEdits({ 'a.txt': AFTER });
}

/** Writes a comment at the cursor. A test has no keyboard focus to type in the field, so this runs the command of its Save button. */
async function comments(w: World, text: string): Promise<void> {
  const { document } = vscode.window.activeTextEditor!;
  const { executeCommand } = vscode.commands;
  let lines: { startLineNumber: number; endLineNumber: number } | undefined;
  const watch = (command: string, ...args: any[]) => {
    lines = command === 'workbench.action.addComment' ? args[0].range : lines;
    return executeCommand(command, ...args);
  };
  Object.assign(vscode.commands, { executeCommand: watch });
  try {
    await w.does('comment');
  } finally {
    Object.assign(vscode.commands, { executeCommand });
  }
  assert.ok(lines, 'there is no field');
  const range = new vscode.Range(lines.startLineNumber - 1, 0, lines.endLineNumber - 1, 0);
  await w.does('saveComment', { thread: { uri: document.uri, range, dispose() {} }, text });
}

export const tests: [string, (w: World) => Promise<void>][] = [
  ['shows the old text and the list when the agent stops', async (w) => {
    w.write('src/a.txt', BEFORE);
    await w.agentEdits({ 'src/a.txt': AFTER, 'b.txt': 'new\n' });
    await w.hears('The agent is done. To review: 3 changes in 2 files.');
    await w.seesOldText('src/a.txt', BEFORE);
    await w.seesOldText('b.txt', '');
    await w.listIs('b.txt | new file', '  new | 1', 'a.txt | src', '  TWO | 2', '  FIVE | 5');
  }],

  ['goes through all changes, also in other files', async (w) => {
    w.write('b.txt', BEFORE);
    w.write('a.txt', BEFORE);
    await w.agentEdits({ 'a.txt': AFTER, 'b.txt': BEFORE.replace('one', 'ONE') });
    for (const [command, name, text] of [
      ['next', 'a.txt', 'TWO'], ['next', 'a.txt', 'FIVE'], ['next', 'b.txt', 'ONE'], ['next', 'a.txt', 'TWO'],
      ['previous', 'b.txt', 'ONE'], ['previous', 'a.txt', 'FIVE'],
    ]) {
      await w.does(command);
      await w.isAt(name, text);
    }
    assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  }],

  ['a change can open without the comparison', async (w) => {
    await reviewing(w);
    const settings = vscode.workspace.getConfiguration('rv');
    await settings.update('openChangesIn', 'file', vscode.ConfigurationTarget.Global);
    try {
      await w.does('next');
      await w.isAt('a.txt', 'TWO');
      assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputText);
    } finally {
      await settings.update('openChangesIn', undefined, vscode.ConfigurationTarget.Global);
    }
  }],

  ['deleted lines belong to the line below them, or to the last line', async (w) => {
    w.write('a.txt', 'one\ntwo\nthree\nfour\nfive');
    await w.agentEdits({ 'a.txt': 'one\nthree\nfour' });
    await w.does('next');
    await w.isAt('a.txt', 'three');
    await w.does('accept');
    await w.isAt('a.txt', 'four');
    await w.does('accept');
    await w.hears('You decided on all changes.');
  }],

  ['accept goes to the next change', async (w) => {
    await reviewing(w);
    await w.does('next');
    await w.does('accept');
    await w.isAt('a.txt', 'FIVE');
    await w.seesOldText('a.txt', AFTER.replace('FIVE', 'five'));
    await w.does('accept');
    await w.hears('You decided on all changes.');
    await w.fileIs('a.txt', AFTER);
    await w.does('submit');
    await w.hears('The agent gets it with your next prompt.');
    w.agentReads(await w.agentStarts(), 'accepted', 'accepted');
  }],

  ['revert restores the file and sends the reason', async (w) => {
    await reviewing(w);
    await w.does('next');
    w.reason = 'no capitals';
    await w.does('revert');
    await w.fileIs('a.txt', AFTER.replace('TWO', 'two'));
    await w.isAt('a.txt', 'two');
    w.agentReads(await w.agentStarts(), 'reverted', 'no capitals');
  }],

  ['the user can cancel and undo a revert', async (w) => {
    await reviewing(w);
    await w.does('next');
    w.reason = undefined;
    await w.does('revert');
    assert.deepStrictEqual(w.questions, ['Why revert?']);
    await w.fileIs('a.txt', AFTER);
    w.reason = '';
    await w.does('revert');
    await w.isAt('a.txt', 'two');
    const { document } = vscode.window.activeTextEditor!;
    await vscode.window.activeTextEditor!.edit((edit) => edit.replace(document.lineAt(1).range, 'TWO')); // "undo" needs the keyboard focus
    await document.save();
    await w.fileIs('a.txt', AFTER);
    await w.listIs('a.txt', '  TWO | 2', '  FIVE | 5');
    assert.strictEqual(await w.agentStarts(), ''); // the user decided about nothing
  }],

  ['an edit of the user in a change decides about it', async (w) => {
    await reviewing(w);
    const editor = await w.opens('a.txt', 2);
    await eventually(() => assert.strictEqual(editor.document.lineAt(1).text, 'TWO'));
    await editor.edit((edit) => {
      edit.replace(editor.document.lineAt(1).range, 'ZWEI');
      edit.insert(new vscode.Position(0, 0), 'top\n');
    });
    await editor.document.save();
    await w.listIs('a.txt', '  FIVE | 6');
    w.agentReads(await w.agentStarts(), 'edited', 'open');
  }],

  ['accept and revert of a whole file', async (w) => {
    w.write('a.txt', BEFORE);
    w.write('b.txt', BEFORE);
    await w.agentEdits({ 'a.txt': AFTER, 'b.txt': AFTER });
    await w.opens('a.txt');
    await w.does('revertFile');
    assert.deepStrictEqual(w.questions, ['Why revert these 2 changes?']);
    await w.fileIs('a.txt', BEFORE);
    await w.does('next');
    await w.isAt('b.txt', 'TWO');
    await w.does('acceptFile');
    await w.hears('You decided on all changes.');
    await w.fileIs('b.txt', AFTER);
  }],

  ['reverts give back exactly the old files', async (w) => {
    const before: Record<string, string> = {
      'bom.txt': '\uFEFFa\nb\n',
      'crlf.txt': 'a\r\nb  \r\nc\r\n',
      'emptied.txt': 'a\nb\n',
      'filled.txt': '',
      'mixed.txt': 'a\nb\r\nc\n',
      'no newline.txt': 'a\nb\nc',
    };
    for (const [name, text] of Object.entries(before)) {
      w.write(name, text);
    }
    await w.opens('crlf.txt');
    await w.agentEdits({
      'bom.txt': 'A\nb\n', 'crlf.txt': 'a\r\nB\r\nc\r\n', 'emptied.txt': '', 'filled.txt': 'a\nb\n', 'mixed.txt': 'a\nb\r\nC\n', 'no newline.txt': 'a',
      'sub/new.txt': 'a\n',
    });
    for (let left = 7; left > 0; left--) {
      await w.does('next');
      await w.does('revertFile');
    }
    await w.hears('You decided on all changes.');
    for (const [name, text] of Object.entries(before)) {
      await w.fileIs(name, text);
    }
    await w.fileIs('sub/new.txt', undefined);
  }],

  ['a revert fits a file that another program changed', async (w) => {
    await reviewing(w);
    await w.does('list');
    await w.listIsAt('TWO');
    w.write('a.txt', `x\ny\nz\n${AFTER}`);
    await w.does('revert', 'list');
    await w.fileIs('a.txt', `x\ny\nz\n${AFTER.replace('TWO', 'two')}`);
  }],

  ['fast keys in the list decide about one change after the other', async (w) => {
    w.write('a.txt', BEFORE);
    w.write('b.txt', BEFORE);
    await w.agentEdits({ 'a.txt': AFTER, 'b.txt': AFTER });
    await w.does('list');
    await w.listIsAt('TWO');
    await Promise.all([w.does('accept', 'list'), w.does('accept', 'list'), w.does('accept', 'list')]);
    await w.listIs('b.txt', '  FIVE | 5');
    assert.strictEqual(w.messages.length, 1);
  }],

  ['after a failed revert, the other changes stay', async (w) => {
    await reviewing(w);
    const file = path.join(w.root, 'a.txt');
    fs.chmodSync(file, 0o444);
    await w.does('revertFile');
    await eventually(() => assert.strictEqual(w.messages.length, 2));
    fs.chmodSync(file, 0o644);
    await w.does('next');
    await w.does('accept');
    await w.listIs('a.txt', '  FIVE | 5');
    await w.fileIs('a.txt', AFTER);
  }],

  ['a file that the user deletes leaves the review', async (w) => {
    await w.agentEdits({ 'new.txt': 'a\n' });
    await w.listIs('new.txt | new file', '  a | 1');
    const deletion = new vscode.WorkspaceEdit();
    deletion.deleteFile(vscode.Uri.file(path.join(w.root, 'new.txt')));
    await vscode.workspace.applyEdit(deletion);
    await w.listIs();
    w.agentReads(await w.agentStarts(), 'new.txt', 'reverted');
  }],

  ['a menu of an editor is for its file', async (w) => {
    w.write('a.txt', BEFORE);
    w.write('b.txt', BEFORE);
    await w.agentEdits({ 'a.txt': AFTER, 'b.txt': AFTER });
    const b = await w.opens('b.txt');
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(w.root, 'a.txt')), { viewColumn: vscode.ViewColumn.Beside });
    await w.does('revertFile', b.document.uri);
    await w.fileIs('b.txt', BEFORE);
    await w.fileIs('a.txt', AFTER);
  }],

  ['a line of the old text belongs to a change or to a line of the file', async () => {
    const review = new Review();
    const range = (start: number, end: number) => ({ start: { line: start }, end: { line: end } });
    review.setChanges({
      uri: 'file:///a.txt', created: false, comments: [],
      changes: [
        { id: 1, range: range(0, 3), oldText: '' }, // three new lines
        { id: 2, range: range(4, 5), oldText: 'b\nc\n' }, // one line for two
        { id: 3, range: range(6, 6), oldText: 'e\n' }, // a deleted line
      ],
    });
    const { fsPath } = vscode.Uri.parse('file:///a.txt');
    assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map((line) => review.lineOf(fsPath, line)), [3, 4, 4, 5, 6, 6]);
  }],

  ['a comment on a line', async (w) => {
    const hook = await reviewing(w);
    await w.does('next');
    await comments(w, 'Why capitals?\nExplain.');
    await w.listIs('a.txt', '  TWO | 2', '  Why capitals? | 2', '  FIVE | 5');
    await w.does('submit');
    await w.hears('The agent works on your feedback.');
    w.agentReads(await hook.output, 'Why capitals?\nExplain.');
  }],

  ['a comment on selected lines', async (w) => {
    await reviewing(w);
    const editor = await w.opens('a.txt');
    editor.selection = new vscode.Selection(2, 0, 3, 4);
    await comments(w, 'Both.');
    await w.listIs('a.txt', '  TWO | 2', '  Both. | 3-4', '  FIVE | 5');
    editor.selection = new vscode.Selection(5, 0, 6, 0); // the whole line 6
    await comments(w, 'One.');
    w.agentReads(await w.agentStarts(), 'comment lines="3-4"', 'Both.', 'comment lines="6"', 'One.');
  }],

  ['a comment on deleted lines', async (w) => {
    w.write('a.txt', BEFORE);
    await w.opens('a.txt');
    await w.agentEdits({ 'a.txt': 'one\nthree\nfour\nfive\nsix\n' });
    await w.does('next');
    await w.isAt('a.txt', 'three');
    await comments(w, 'Middle.');
    await w.listIs('a.txt', '  two | 2', '  Middle. | 2', '  seven | 6');
    await w.opens('a.txt', 5);
    await comments(w, 'Last.');
    await w.listIs('a.txt', '  two | 2', '  Middle. | 2', '  seven | 6', '  Last. | 6');
    w.agentReads(await w.agentStarts(), 'Middle.', '-two', 'Last.', '-seven');
  }],

  ['the user can change and delete a comment', async (w) => {
    await reviewing(w);
    await w.opens('a.txt', 3);
    await comments(w, 'First.');
    await w.listIs('a.txt', '  TWO | 2', '  First. | 3', '  FIVE | 5');
    const file = path.join(w.root, 'a.txt');
    const comment = { kind: 'comment', path: file, start: 2, end: 3, text: 'First.' };
    await w.does('saveEditedComment', { comment, body: 'Second.' });
    await w.listIs('a.txt', '  TWO | 2', '  Second. | 3', '  FIVE | 5');
    await w.does('deleteComment', comment);
    await w.listIs('a.txt', '  TWO | 2', '  FIVE | 5');
  }],

  ['a second comment on the same lines keeps the first one', async (w) => {
    await reviewing(w);
    for (const text of ['First.', 'Second.']) {
      const thread = { uri: vscode.Uri.file(path.join(w.root, 'a.txt')), range: new vscode.Range(2, 0, 2, 0), dispose() {} };
      await w.does('saveComment', { thread, text });
    }
    w.agentReads(await w.agentStarts(), 'First.\n\nSecond.');
  }],

  ['a review with only the list', async (w) => {
    w.write('a.txt', BEFORE);
    w.write('b.txt', BEFORE);
    const hook = await w.agentEdits({ 'a.txt': AFTER, 'b.txt': AFTER });
    await w.does('list');
    await w.isAt('a.txt', 'TWO');
    await w.listIsAt('TWO');
    await w.does('accept', 'list');
    await w.isAt('a.txt', 'FIVE');
    await w.listIsAt('FIVE');
    await w.does('accept', 'list');
    await w.isAt('b.txt', 'TWO');
    await w.listIsAt('TWO');
    await w.does('revertFile', 'list');
    await w.fileIs('b.txt', BEFORE);
    await w.hears('You decided on all changes.');
    await w.does('submit');
    w.agentReads(await hook.output, 'accepted', 'b.txt', 'reverted', 'reverted');
  }],

  ['the review is closed while the agent works', async (w) => {
    await reviewing(w);
    await w.does('next');
    await w.agentStarts();
    await w.listIs();
    assert.deepStrictEqual(await w.buttons('a.txt'), []);
    await w.does('accept');
    await w.hears('The review is closed while the agent works.');
    await w.agentStops();
    await w.does('accept');
    await w.isAt('a.txt', 'FIVE');
  }],

  ['the user must first save a file with unsaved edits', async (w) => {
    await reviewing(w);
    await w.does('next');
    await w.isAt('a.txt', 'TWO');
    const editor = vscode.window.activeTextEditor!;
    await editor.edit((edit) => edit.insert(new vscode.Position(7, 0), 'extra\n'));
    for (const command of ['accept', 'revert', 'comment', 'submit']) {
      w.messages = [];
      await w.does(command);
      await w.hears('a.txt has unsaved edits.');
    }
    const thread = { uri: editor.document.uri, range: new vscode.Range(2, 0, 2, 0), dispose() {} };
    await assert.rejects(w.does('saveComment', { thread, text: 'Why?' })); // so VS Code keeps the text
    await editor.document.save();
    await w.does('revert');
    await w.fileIs('a.txt', `${AFTER.replace('TWO', 'two')}extra\n`);
  }],

  ['the user hears about a waiting review, and about a turn without changes', async (w) => {
    await reviewing(w);
    await w.does('stop');
    await w.does('start');
    await w.hears('To review: 2 changes in 1 file.');
    await w.opens('a.txt');
    await w.does('acceptFile');
    await w.agentStarts();
    await w.agentStops();
    await w.hears('The agent is done. There are no changes to review.');
  }],

  ['the buttons in the file, and the user can hide them', async (w) => {
    await reviewing(w);
    const all = ['2 Accept', '2 Revert', '2 Compare', '5 Accept', '5 Revert', '5 Compare'];
    await eventually(async () => assert.deepStrictEqual(await w.buttons('a.txt'), all));
    await w.does('toggle');
    assert.deepStrictEqual(await w.buttons('a.txt'), []);
    await w.does('toggle');
    assert.deepStrictEqual(await w.buttons('a.txt'), all);
  }],

  ['another editor can have the review', async (w) => {
    await w.does('stop');
    const other = spawn(process.env.RV!, ['serve'], { cwd: w.root });
    const message = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { rootUri: vscode.Uri.file(w.root).toString() } });
    other.stdin.write(`Content-Length: ${message.length}\r\n\r\n${message}`);
    await new Promise((resolve) => other.stdout.once('data', resolve));
    await w.does('start');
    await w.hears('Another editor has the review of this project.');
    const ended = new Promise((resolve) => other.once('exit', resolve));
    other.stdin.end();
    await ended;
    w.messages = [];
    await w.does('start');
    await reviewing(w);
    assert.strictEqual(w.messages.length, 1);
  }],

  ['explains that the program is missing', async (w) => {
    const settings = vscode.workspace.getConfiguration('rv');
    const old = settings.inspect('path')!.globalValue;
    await settings.update('path', 'rv-is-not-here', vscode.ConfigurationTarget.Global);
    try {
      await w.does('start');
      await w.hears('"rv-is-not-here" is not installed or not in the PATH.');
      w.messages = [];
      await w.does('next');
      await w.hears('rv does not run. "rv-is-not-here" is not installed');
    } finally {
      await settings.update('path', old, vscode.ConfigurationTarget.Global);
    }
  }],

  ['the list names the files that rv cannot review', async (w) => {
    w.write('latin1.txt', Buffer.from('caf\xe9\n', 'latin1'));
    await w.agentEdits({ 'latin1.txt': Buffer.from('th\xe9\n', 'latin1') });
    await w.listIs('Not in the review', '  latin1.txt | the file is not UTF-8 text');
  }],

  ['checks the settings of the agent', async (w) => {
    await w.does('check');
    await w.hears('hooks are missing');
    const hook = { type: 'command', command: 'rv', args: ['hook', 'claude'] };
    const events = ['SessionStart', 'UserPromptSubmit', 'Interrupt', 'StopFailure', 'SessionEnd'];
    const settings = {
      permissions: { allow: [process.platform === 'win32' ? 'Read(~/AppData/Local/rv/**)' : 'Read(~/.local/state/rv/**)'] },
      hooks: {
        PreToolUse: [{ matcher: 'Edit|Write', hooks: [hook] }],
        Stop: [{ hooks: [{ ...hook, asyncRewake: true, timeout: 86400 }] }],
        ...Object.fromEntries(events.map((event) => [event, [{ hooks: [hook] }]])),
      },
    };
    w.write('.claude/settings.json', JSON.stringify(settings));
    await w.does('check');
    await w.hears('The settings of the agent are complete.');
  }],
];
