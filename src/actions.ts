import * as vscode from 'vscode';
import { Comments } from './comments';
import { checkSaved, compare, lastLine, loaded, OLD_TEXT, show } from './editors';
import { Entry, List } from './list';
import { Change, Review } from './review';
import { Server } from './server';
import { count } from './text';

/**
 * What a command is for. A key in the list gives "list", a button in the list
 * gives its entry, and a button in the code gives its change. All others are
 * for the cursor. The menu of an editor also gives its file.
 */
export type Target = 'list' | Entry | { button: Change } | vscode.Uri | undefined;

export class Actions {
  constructor(
    private readonly review: Review,
    private readonly server: Server,
    private readonly list: List,
    private readonly comments: Comments,
  ) {}

  /** Accepts a change, or all changes of a file in the list. */
  async accept(target: Target): Promise<void> {
    await this.acceptAll(await this.changes(target), target);
  }

  /** Reverts a change, or all changes of a file in the list. */
  async revert(target: Target): Promise<void> {
    await this.revertAll(await this.changes(target), target);
  }

  /** Accepts all changes in the file of the list, the menu or the cursor. */
  async acceptFile(target: Target): Promise<void> {
    await this.acceptAll(await this.fileChanges(target), target);
  }

  /** Reverts all changes in the file of the list, the menu or the cursor. */
  async revertFile(target: Target): Promise<void> {
    await this.revertAll(await this.fileChanges(target), target);
  }

  /** Opens the field to write a comment on the selected lines or on an entry. */
  async comment(target: Target): Promise<void> {
    this.checkOpen();
    const entry = this.entry(target);
    if (entry || target === 'list') {
      return entry?.kind === 'change' || entry?.kind === 'comment' ? this.comments.writeAt(entry) : undefined;
    }
    const { path, line, editor } = await this.cursor();
    if (!editor) {
      throw new Error('You can comment only on files of the project.');
    }
    const { start, end, isEmpty } = editor.selection;
    const first = Math.min(start.line, lastLine(editor.document));
    // A selection of whole lines ends at the start of the line below them.
    const last = Math.min(end.character === 0 ? end.line - 1 : end.line, lastLine(editor.document));
    const selected = { path, start: first, end: Math.max(first, last) + 1 };
    await this.comments.write((isEmpty && this.review.commentAt(path, line)) || selected);
  }

  /** Deletes a comment in the list, and goes to the next change. */
  async deleteComment(target: Target): Promise<void> {
    this.checkOpen();
    const entry = this.entry(target);
    if (entry?.kind === 'comment') {
      await this.comments.delete(entry);
      await this.goInList(this.review.changeAfter(entry.path, entry.start - 1));
    }
  }

  /** Goes to the next change, also in a different file. */
  async next(): Promise<void> {
    const { path, line, lineCount } = await this.cursor();
    await this.go(this.review.changeAfter(path, this.review.changeAt(path, line, lineCount)?.start ?? line));
  }

  /** Goes to the previous change, also in a different file. */
  async previous(): Promise<void> {
    const { path, line, lineCount } = await this.cursor();
    await this.go(this.review.changeBefore(path, this.review.changeAt(path, line, lineCount)?.start ?? line));
  }

  /** Shows a file next to its old text, at a button or at the cursor. */
  async compare(target: Target): Promise<void> {
    this.checkOpen();
    const { path, line } = await this.cursor();
    await compare(this.buttonChange(target) ?? { path, start: line, end: line });
  }

  /** Shows an entry of the list in the code. */
  async show(target: Target, preserveFocus: boolean): Promise<void> {
    const entry = this.entry(target);
    const place = entry?.kind === 'file' ? (entry.changes[0] ?? entry.comments[0]) : entry;
    if (place && place.kind !== 'notReviewable') {
      await show(this.review, place, preserveFocus);
    }
  }

  /** Opens the list at the change under the cursor, or at the next one. */
  async openList(): Promise<void> {
    const { path, line, lineCount } = await this.cursor();
    await vscode.commands.executeCommand('rv.changes.focus');
    if (this.review.working === false) {
      await this.goInList(this.review.changeAt(path, line, lineCount) ?? this.review.changeAfter(path, line));
    }
  }

  /** Submits the review if no file has unsaved edits. */
  async submit(): Promise<void> {
    this.checkOpen();
    this.review.files().forEach((file) => checkSaved(file.path));
    const { woken } = await this.server.request<{ woken: boolean }>('rv/submit');
    vscode.window.showInformationMessage(
      woken ? 'The agent works on your feedback.' : 'rv saved your feedback. The agent gets it with your next prompt.',
    );
  }

  /** Returns the place of the cursor. Without a file, the path is empty. In the old text, it is the same place in the file. */
  private async cursor(): Promise<{ path: string; line: number; lineCount: number; editor?: vscode.TextEditor }> {
    const editor = vscode.window.activeTextEditor;
    const { scheme, fsPath: path } = editor?.document.uri ?? {};
    if (!editor || !path || (scheme !== 'file' && scheme !== OLD_TEXT)) {
      return { path: '', line: 0, lineCount: 0 };
    }
    await loaded(path);
    const { line } = editor.selection.active;
    return scheme === OLD_TEXT
      ? { path, line: this.review.lineOf(path, line), lineCount: Infinity }
      : { path, line, lineCount: editor.document.lineCount, editor };
  }

  /** Throws an error if the review is not open. */
  private checkOpen(): void {
    if (!this.server.running) {
      throw new Error(`rv does not run. ${this.server.problem}`);
    }
    if (this.review.working !== false) {
      throw new Error('The review is closed while the agent works.');
    }
  }

  /** Returns the entry of the list that a command is for. */
  private entry(target: Target): Entry | undefined {
    if (target === 'list') {
      return this.list.selected();
    }
    return target && 'kind' in target ? target : undefined;
  }

  /** Returns the change if the command comes from a button in the code. */
  private buttonChange(target: Target): Change | undefined {
    return target && typeof target === 'object' && 'button' in target ? target.button : undefined;
  }

  /** Returns the change that a command is for, or all changes of a file in the list. */
  private async changes(target: Target): Promise<Change[]> {
    this.checkOpen();
    const entry = this.entry(target);
    if (entry || target === 'list') {
      return entry?.kind === 'change' ? [entry] : entry?.kind === 'file' ? entry.changes : [];
    }
    const { path, line, lineCount } = await this.cursor();
    const change = this.buttonChange(target) ?? this.review.changeAt(path, line, lineCount);
    if (!change) {
      throw new Error(this.review.changes().length > 0 ? 'There is no change at the cursor.' : 'There are no changes to review.');
    }
    return [change];
  }

  /** Returns all changes in the file of the list, the menu or the cursor. */
  private async fileChanges(target: Target): Promise<Change[]> {
    this.checkOpen();
    const path = target instanceof vscode.Uri ? target.fsPath : (this.entry(target)?.path ?? (await this.cursor()).path);
    const changes = this.review.file(path)?.changes ?? [];
    if (changes.length === 0) {
      throw new Error('There are no changes in this file.');
    }
    return changes;
  }

  /** Accepts changes of one file. */
  private async acceptAll(changes: Change[], target: Target): Promise<void> {
    if (changes.length > 0) {
      const inList = this.entry(target) !== undefined; // the accept removes the entry
      checkSaved(changes[0].path);
      for (const { id } of changes) {
        await this.server.request('rv/accept', { id });
      }
      await this.settle(changes[0], inList, false);
    }
  }

  /** Asks for a reason and reverts changes of one file. */
  private async revertAll(changes: Change[], target: Target): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    const inList = this.entry(target) !== undefined;
    checkSaved(changes[0].path);
    const reason = await vscode.window.showInputBox({
      title: changes.length === 1 ? 'Why revert?' : `Why revert these ${changes.length} changes?`,
      placeHolder: 'Reason for the agent (optional)',
    });
    if (reason !== undefined) {
      checkSaved(changes[0].path);
      await this.server.revert(changes, reason.trim());
      await this.settle(changes[0], inList, true);
    }
  }

  /** Goes to the next change after a decision, or says that there is none. */
  private async settle(decided: Change, inList: boolean, reverted: boolean): Promise<void> {
    this.checkOpen();
    const next = this.review.changeAfter(decided.path, decided.start - 1);
    if (!next) {
      vscode.window.showInformationMessage('You decided on all changes.', 'Submit to the agent').then((button) => {
        if (button) {
          vscode.commands.executeCommand('rv.submit');
        }
      });
    } else if (inList) {
      await this.goInList(next);
    } else if (reverted) {
      // Stay here, so that an undo is for the revert and not for something else.
      const { path, editor } = await this.cursor();
      if (editor && path === decided.path) {
        const start = new vscode.Position(decided.start, 0);
        editor.selection = new vscode.Selection(start, start);
      }
      vscode.window.setStatusBarMessage(`Reverted. ${count(this.review.changes().length, 'change')} to review.`, 5000);
    } else if (vscode.workspace.getConfiguration('rv').get('autoAdvance')) {
      await show(this.review, next);
    }
  }

  /** Goes to a change in the code. */
  private async go(change: Change | undefined): Promise<void> {
    this.checkOpen();
    if (!change) {
      throw new Error('There are no changes to review.');
    }
    await show(this.review, change);
  }

  /** Goes to a change in the list, and the code follows. */
  private async goInList(change: Change | undefined): Promise<void> {
    if (change) {
      await show(this.review, change, true);
      await this.list.select(change);
    }
  }
}
