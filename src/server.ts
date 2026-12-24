import { ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { createMessageConnection, MessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
import { loaded } from './editors';
import { Change, Review } from './review';
import { readText, replaceLines } from './text';

interface WorkspaceEdit {
  changes?: Record<string, { range: { start: { line: number }; end: { line: number } }; newText: string }[]>;
  documentChanges?: { uri: string }[]; // rv sends only deletes
}

/** Returns the project folder: the one with ".git" at or above the first workspace folder, or else that folder. */
function findRoot(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  for (let dir = folder; dir; dir = nodePath.dirname(dir)) {
    if (fs.existsSync(nodePath.join(dir, '.git'))) {
      return dir;
    }
    if (dir === nodePath.dirname(dir)) {
      break;
    }
  }
  return folder;
}

/** Returns the program from the settings: its name or its path. */
function program(): string {
  return vscode.workspace.getConfiguration('rv').get('path', 'rv');
}

/**
 * Does the edits for the reverts in one file, from the last line to the first.
 * It writes to the disk, because a save in the editor can also format the file.
 * There is only one write, so that one undo is for all of them.
 */
async function applyEdits(edits: WorkspaceEdit[]): Promise<void> {
  const [{ documentChanges }] = edits;
  if (documentChanges) {
    const deletion = new vscode.WorkspaceEdit();
    deletion.deleteFile(vscode.Uri.parse(documentChanges[0].uri));
    if (!(await vscode.workspace.applyEdit(deletion))) {
      throw new Error('VS Code did not delete the file.');
    }
    return;
  }
  const places = edits.flatMap(({ changes }) => Object.entries(changes!));
  const file = vscode.Uri.parse(places[0][0]);
  let text = await readText(file.fsPath);
  for (const [, [{ range, newText }]] of places) {
    text = replaceLines(text, range.start.line, range.end.line, newText);
  }
  await vscode.workspace.fs.writeFile(file, Buffer.from(text));
}

export class Server {
  root: string | undefined;
  running = false;
  /** Why the server does not run. */
  problem = 'It did not start yet.';
  /** The program is not installed. */
  missing = false;
  private stopped = false; // by the user
  private child: ChildProcess | undefined;
  private connection: MessageConnection | undefined;
  private attempt = 0;
  private edits: { edit: WorkspaceEdit; reply: (answer: object) => void }[] = []; // that rv sent for a revert

  constructor(private readonly review: Review) {}

  /** Starts the server, or starts it again. */
  async start(): Promise<void> {
    this.stopped = false;
    const attempt = ++this.attempt;
    await this.end('It starts now.');
    if (attempt !== this.attempt) {
      return; // a later start does the work
    }
    try {
      await this.connect();
    } catch (error) {
      if (attempt === this.attempt) {
        await this.end((error as Error).message);
      }
      throw error;
    }
  }

  /** Starts the server if it does not run and the user did not stop it. Problems are only in the list. */
  async autostart(): Promise<void> {
    if (!this.child && !this.stopped && vscode.workspace.getConfiguration('rv').get('autostart')) {
      await this.start().catch(() => {});
    }
  }

  /** Stops the server until the user starts it again. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.attempt++;
    await this.end('It is stopped.');
  }

  /** Sends a request. If rv answers with an error, it throws this error. */
  async request<T>(method: string, params: object = {}): Promise<T> {
    if (!this.running) {
      throw new Error(`rv does not run. ${this.problem}`);
    }
    return this.connection!.sendRequest<T>(method, params);
  }

  /** Reverts changes of one file. If the write fails, rv gets no reply and the changes stay open. */
  async revert(changes: Change[], reason: string): Promise<void> {
    this.saved(vscode.Uri.file(changes[0].path)); // another program can also have changed the file
    this.edits = [];
    // In this order, the edits do not move each other's lines.
    for (const { id } of [...changes].reverse()) {
      await this.request('rv/revert', { id, reason });
    }
    if (this.edits.length === 0) {
      throw new Error('This change is not in the review any more.');
    }
    await applyEdits(this.edits.map(({ edit }) => edit));
    await loaded(changes[0].path); // VS Code now moves the comments, and then rv sends their correct lines
    const updated = this.review.next();
    this.edits.forEach(({ reply }) => reply({ applied: true }));
    await updated;
  }

  /** Tells the server that the user saved or deleted a file. */
  saved(uri: vscode.Uri): void {
    if (this.running) {
      this.connection!.sendNotification('textDocument/didSave', { textDocument: { uri: uri.toString() } });
    }
  }

  /** Returns what is missing in the settings of the agent, or an empty text. */
  checkSettings(): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(program(), ['check'], { cwd: this.root ?? findRoot() }, (error, stdout, stderr) => {
        if (error && !stdout) {
          reject(new Error(`"rv check" does not work. ${stderr || error.message}`));
        } else {
          resolve(stdout.trim());
        }
      });
    });
  }

  /** Starts the program and waits until it is ready. */
  private async connect(): Promise<void> {
    this.missing = false;
    this.root = findRoot();
    if (!this.root) {
      throw new Error('Open a folder first.');
    }
    const child = spawn(program(), ['serve'], { cwd: this.root, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', () => {
        this.missing = true;
        reject(new Error(`"${program()}" is not installed or not in the PATH.`));
      });
    });

    const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    this.connection = connection;
    connection.onNotification('rv/changes', (params) => this.review.setChanges(params));
    connection.onNotification('rv/status', (params) => this.review.setStatus(params));
    connection.onNotification('window/showMessage', (params) => vscode.window.showErrorMessage(params.message));
    connection.onRequest('workspace/applyEdit', ({ edit }) => new Promise((reply) => this.edits.push({ edit, reply })));
    connection.onError(() => {}); // the exit of the program shows a message
    child.once('exit', () => {
      if (this.child === child && this.running) {
        this.end('It stopped unexpectedly.');
        vscode.window.showErrorMessage('rv stopped unexpectedly.', 'Start').then((button) => {
          if (button) {
            vscode.commands.executeCommand('rv.start');
          }
        });
      }
    });
    connection.listen();

    const exited = new Promise<never>((_, reject) => {
      child.once('exit', () => reject(new Error('it stopped at the start')));
    });
    try {
      await Promise.race([exited, connection.sendRequest('initialize', { rootUri: vscode.Uri.file(this.root).toString() })]);
    } catch (error) {
      const { message } = error as Error;
      throw new Error(`${message[0].toUpperCase()}${message.slice(1)}.`);
    }
    if (this.child === child) {
      this.running = true;
      connection.sendNotification('initialized', {});
    }
  }

  /** Forgets the review and ends the program. Only one program can have the review, so this waits until it ends. */
  private async end(problem: string): Promise<void> {
    const { child, connection } = this;
    this.child = this.connection = undefined;
    this.running = false;
    this.problem = problem;
    this.review.reset();
    if (child && connection && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin!.on('error', () => {}); // the program can end before it reads the message
      connection.sendNotification('exit').catch(() => {});
      await exited;
    }
    connection?.dispose();
  }
}
