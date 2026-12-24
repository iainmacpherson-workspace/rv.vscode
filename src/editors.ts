import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { Place, Review } from './review';
import { readText, replaceLines } from './text';

export const OLD_TEXT = 'rv-old';

/** Gives the comparison its left side: the files without the open changes. */
export class OldText implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly review: Review) {}

  /** Starts to give the old text. The result stops it. */
  register(): vscode.Disposable {
    return vscode.Disposable.from(
      vscode.workspace.registerTextDocumentContentProvider(OLD_TEXT, this),
      this.review.onUpdate(() => {
        // While the agent works, the line numbers do not belong to the files.
        if (!this.review.working) {
          vscode.workspace.textDocuments.filter((d) => d.uri.scheme === OLD_TEXT).forEach((d) => this.changed.fire(d.uri));
        }
      }),
    );
  }

  /** Returns the text of a file with the old text of its open changes. */
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const text = await readText(uri.fsPath);
    const changes = this.review.file(uri.fsPath)?.changes ?? [];
    return changes.reduceRight((old, c) => replaceLines(old, c.start, c.end, c.old), text);
  }
}

/** Reports whether an editor is a part of a comparison. VS Code gives a column only to the other editors. */
export function inComparison(editor: vscode.TextEditor): boolean {
  return editor.viewColumn === undefined;
}

/** Returns the document of a file, if VS Code has it open. */
function openDocument(path: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === path);
}

/**
 * Waits until an open file has the text from the disk. VS Code needs a moment to
 * see a change, and then it moves the cursor. On some file systems it does not
 * see changes, so the wait has a limit.
 */
export async function loaded(path: string): Promise<void> {
  const plain = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const document = openDocument(path);
  for (const end = Date.now() + 2000; document && !document.isDirty && Date.now() < end; ) {
    if (plain(document.getText()) === plain(await readText(path))) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Returns the last line with text that a comment can belong to. */
export function lastLine(document: vscode.TextDocument): number {
  const last = document.lineCount - 1;
  return last > 0 && document.lineAt(last).text === '' ? last - 1 : last;
}

/** Throws an error if a file has unsaved edits. The line numbers of rv belong to the saved file. */
export function checkSaved(path: string): void {
  if (openDocument(path)?.isDirty) {
    throw new Error(`${nodePath.basename(path)} has unsaved edits.`);
  }
}

/** Shows a place in the comparison of its file. */
export async function compare(place: Place, preserveFocus = false): Promise<void> {
  const file = vscode.Uri.file(place.path);
  await loaded(place.path);
  await vscode.commands.executeCommand(
    'vscode.diff',
    file.with({ scheme: OLD_TEXT }),
    file,
    `${nodePath.basename(place.path)} (review)`,
    options(place, preserveFocus),
  );
}

/** Shows a place. A file with changes opens as the settings say. */
export async function show(review: Review, place: Place, preserveFocus = false): Promise<void> {
  const setting = vscode.workspace.getConfiguration('rv').get('openChangesIn');
  if (setting === 'comparison' && review.file(place.path)?.changes.length) {
    await compare(place, preserveFocus);
  } else {
    await loaded(place.path);
    await vscode.window.showTextDocument(vscode.Uri.file(place.path), options(place, preserveFocus));
  }
}

/** Returns the options that put the cursor at a place. */
function options(place: Place, preserveFocus: boolean): vscode.TextDocumentShowOptions {
  return { preserveFocus, preview: true, selection: new vscode.Range(place.start, 0, place.start, 0) };
}
