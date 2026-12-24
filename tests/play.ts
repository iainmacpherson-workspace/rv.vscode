import * as assert from 'node:assert';
import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

const extension = () => vscode.extensions.getExtension('iainmacpherson-workspace.rv')!;

/** Waits until a check does not fail any more. */
export async function eventually<T>(check: () => T | Promise<T>): Promise<T> {
  const end = Date.now() + 5000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/** A hook that runs, and its output when it ends. */
export interface Hook {
  process: ChildProcess;
  output: Promise<string>;
}

/** A project with an agent and a user. */
export class World {
  readonly root = process.env.CLAUDE_PROJECT_DIR!;
  messages: string[] = [];
  /** What the user answers when rv asks for a reason. Undefined cancels. */
  reason: string | undefined = '';
  questions: string[] = [];
  private readonly hooks: ChildProcess[] = [];

  /** Starts with an empty project and a new server. */
  async reset(): Promise<void> {
    const record = async (message: string) => void this.messages.push(message);
    Object.assign(vscode.window, {
      showInformationMessage: record,
      showWarningMessage: record,
      showErrorMessage: record,
      showInputBox: async (options: vscode.InputBoxOptions) => {
        this.questions.push(options.title!);
        return this.reason;
      },
    });
    await extension().activate();
    await this.does('stop');
    for (const name of fs.readdirSync(this.root).filter((n) => n !== '.git')) {
      fs.rmSync(path.join(this.root, name), { recursive: true });
    }
    fs.rmSync(process.env.XDG_STATE_HOME!, { recursive: true, force: true });
    await this.does('start');
    this.messages = [];
  }

  /** Ends the hooks that still run and closes the editors. */
  async clean(): Promise<void> {
    this.hooks.forEach((hook) => hook.kill());
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }

  /** Runs a command of rv, for example "accept". */
  async does(command: string, ...args: unknown[]): Promise<void> {
    await vscode.commands.executeCommand(`rv.${command}`, ...args);
  }

  /** Writes a file of the project, as the agent or another program does. */
  write(name: string, text: string | Buffer): void {
    const file = path.join(this.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  /** Waits until a file has a text. Undefined waits until the file does not exist. */
  async fileIs(name: string, want: string | undefined): Promise<void> {
    const file = path.join(this.root, name);
    await eventually(() => assert.strictEqual(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined, want));
  }

  /** Starts the hook of an event, as Claude Code does. */
  hook(event: string, extra: object = {}): Hook {
    const child = spawn(process.env.RV!, ['hook', 'claude'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.hooks.push(child);
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: 'session', ...extra }));
    let text = '';
    child.stdout.on('data', (data) => (text += data));
    return { process: child, output: new Promise((resolve) => child.once('close', () => resolve(text))) };
  }

  /** Sends a prompt, and returns the text that the agent gets with it. */
  agentStarts(): Promise<string> {
    return this.hook('UserPromptSubmit').output;
  }

  /** Plays one turn of the agent, and waits until the user hears about it. Returns the hook that waits for a submit. */
  async agentEdits(files: Record<string, string | Buffer>): Promise<Hook> {
    await this.agentStarts();
    for (const [name, text] of Object.entries(files)) {
      await this.hook('PreToolUse', { tool_input: { file_path: path.join(this.root, name) } }).output;
      this.write(name, text);
    }
    return this.agentStops();
  }

  /** Ends the turn of the agent. Returns the hook that waits for a submit. */
  async agentStops(): Promise<Hook> {
    this.messages = [];
    const hook = this.hook('Stop');
    await this.hears('The agent is done.');
    return hook;
  }

  /** Checks that the feedback file, which a text for the agent names, has these texts in this order. */
  agentReads(text: string, ...wanted: string[]): void {
    const file = /The feedback is in `(.*?)`/.exec(text)?.[1];
    assert.ok(file, `no feedback in: ${text}`);
    const feedback = fs.readFileSync(file, 'utf8');
    let from = 0;
    for (const want of wanted) {
      const at = feedback.indexOf(want, from);
      assert.ok(at >= 0, `the feedback does not have "${want}":\n${feedback}`);
      from = at + want.length;
    }
  }

  /** Opens a file with the cursor at a line, counted from 1. */
  async opens(name: string, line = 1): Promise<vscode.TextEditor> {
    const file = path.join(this.root, name);
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
    // VS Code can still have the text of the previous test.
    await eventually(() => assert.strictEqual(editor.document.getText(), fs.readFileSync(file, 'utf8')));
    editor.selection = new vscode.Selection(line - 1, 0, line - 1, 0);
    return editor;
  }

  /** Waits until a message to the user contains this text. */
  async hears(text: string): Promise<void> {
    await eventually(() => assert.ok(this.messages.some((m) => m.includes(text)), `no message "${text}"`));
  }

  /** Waits until the cursor is on a line with this text. */
  async isAt(name: string, text: string): Promise<void> {
    await eventually(() => {
      const editor = vscode.window.activeTextEditor;
      assert.ok(editor, 'no editor is open');
      const { document, selection } = editor;
      assert.deepStrictEqual(
        [document.uri.scheme, path.relative(this.root, document.uri.fsPath), document.lineAt(selection.active.line).text],
        ['file', path.normalize(name), text],
      );
    });
  }

  /** Waits until the comparison of a file has this text on the left side. */
  async seesOldText(name: string, want: string): Promise<void> {
    const uri = vscode.Uri.file(path.join(this.root, name)).with({ scheme: 'rv-old' });
    const document = await vscode.workspace.openTextDocument(uri);
    await eventually(() => assert.strictEqual(document.getText(), want));
  }

  /** Returns the buttons in a file with their lines, for example "2 Accept". */
  async buttons(name: string): Promise<string[]> {
    const uri = vscode.Uri.file(path.join(this.root, name));
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri);
    return lenses.map((l) => `${l.range.start.line + 1} ${l.command?.title}`);
  }

  /** Returns the list as text. Entries below an entry have two more spaces. */
  async list(): Promise<string[]> {
    const { list } = extension().exports;
    const lines: string[] = [];
    const add = async (entry: unknown, indent: string) => {
      for (const child of list.getChildren(entry)) {
        const item: vscode.TreeItem = await list.getTreeItem(child);
        const label = item.label || path.basename(item.resourceUri!.fsPath);
        lines.push([indent + label, item.description].filter(Boolean).join(' | '));
        await add(child, `${indent}  `);
      }
    };
    await add(undefined, '');
    return lines;
  }

  /** Waits until the entry with this label is selected. */
  async listIsAt(label: string): Promise<void> {
    const { list } = extension().exports;
    await eventually(async () => {
      const entry = list.selected();
      assert.strictEqual(entry && (await list.getTreeItem(entry)).label, label);
    });
  }

  /** Waits until the list has exactly these lines. */
  async listIs(...want: string[]): Promise<void> {
    await eventually(async () => assert.deepStrictEqual(await this.list(), want));
  }
}
