import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { checkSaved, lastLine, show } from './editors';
import { Comment, Place, Review } from './review';
import { Server } from './server';

/** A comment of the user, as VS Code shows it. */
export class ShownComment implements vscode.Comment {
  readonly author = { name: 'You' };

  constructor(
    readonly comment: Comment,
    readonly mode = vscode.CommentMode.Preview,
    public body = comment.text,
  ) {}
}

export class Comments {
  private readonly controller = vscode.comments.createCommentController('rv', 'Comments for the agent');
  private threads: vscode.CommentThread[] = [];
  private fromList = false; // the user opened the field in the list
  private allowed = ''; // a file that is not in the review, but that the user comments on
  visible = true;

  constructor(
    private readonly review: Review,
    private readonly server: Server,
  ) {
    this.controller.options = { prompt: 'Comment for the agent', placeHolder: 'Write a comment for the agent' };
  }

  /** Starts to show the comments. The result stops it. */
  register(): vscode.Disposable {
    return vscode.Disposable.from(
      this.controller,
      this.review.onUpdate(() => this.draw()),
    );
  }

  /** Shows the comments of the review. Threads that are still correct stay, because the user can be typing in them. */
  draw(): void {
    const open = this.review.working === false;
    this.controller.commentingRangeProvider = open ? { provideCommentingRanges: (d) => this.ranges(d) } : undefined;
    const wanted = open && this.visible ? this.review.files().flatMap((file) => file.comments) : [];
    const key = (c: Comment) => JSON.stringify([c.path, c.start, c.end, c.text]);
    const old = new Map(this.threads.map((t) => [key((t.comments[0] as ShownComment).comment), t]));
    this.threads = wanted.map((comment) => {
      const thread = old.get(key(comment)) ?? this.thread(comment);
      old.delete(key(comment));
      return thread;
    });
    old.forEach((thread) => thread.dispose());
  }

  /** Opens the field to write a comment, or to change the comment that is there. */
  async write(place: Place): Promise<void> {
    if (nodePath.relative(this.server.root!, place.path).startsWith('..')) {
      throw new Error('You can comment only on files of the project.');
    }
    checkSaved(place.path);
    // Deleted lines have no line of their own, so their field is at the line that they belong to.
    const last = lastLine(await vscode.workspace.openTextDocument(vscode.Uri.file(place.path)));
    const start = Math.min(place.start, last);
    const end = Math.max(place.end, start + 1);
    // VS Code has one field for all comments that end on the same line.
    const existing = this.threads.find((t) => t.uri.fsPath === place.path && Math.min(t.range!.end.line, last) === end - 1);
    if (existing) {
      return this.setMode(existing.comments[0] as ShownComment, vscode.CommentMode.Editing);
    }
    await this.allow(place.path);
    // Only this command puts the cursor in the field.
    await vscode.commands.executeCommand('workbench.action.addComment', {
      range: { startLineNumber: start + 1, endLineNumber: end, endColumn: 1 },
    });
  }

  /** Goes to a place and opens the field to write a comment. */
  async writeAt(place: Place): Promise<void> {
    this.fromList = true;
    await show(this.review, place);
    await this.write(place);
  }

  /** Saves a new comment. If its lines already have a comment, the new text goes below the old one. */
  async save({ thread, text }: vscode.CommentReply): Promise<void> {
    const path = thread.uri.fsPath;
    checkSaved(path);
    const place = await this.placeOf(thread);
    const existing = this.review.file(path)?.comments.find((c) => c.start === place.start && c.end === place.end);
    await this.send(place, existing ? `${existing.text}\n\n${text.trim()}` : text.trim());
    thread.dispose();
    await this.goBack();
  }

  /** Returns what a new comment is about: the deleted lines that belong to its line, or its own lines. */
  private async placeOf({ uri, range }: vscode.CommentThread): Promise<Place> {
    const { start, end } = range!;
    if (start.line === end.line) {
      const lineCount = lastLine(await vscode.workspace.openTextDocument(uri)) + 1;
      const change = this.review.changeAt(uri.fsPath, start.line, lineCount);
      if (change && change.start === change.end) {
        return change;
      }
    }
    return { path: uri.fsPath, start: start.line, end: end.line + 1 };
  }

  /** Saves the text of a comment that the user changed. If this fails, the text stays in the field. */
  async saveEdited(shown: ShownComment): Promise<void> {
    try {
      checkSaved(shown.comment.path);
      await this.send(shown.comment, shown.body.trim());
      this.setMode(shown, vscode.CommentMode.Preview);
    } catch (error) {
      this.setMode(shown, vscode.CommentMode.Editing, shown.body); // VS Code has already closed the field
      throw error;
    }
    await this.goBack();
  }

  /** Lets the user change a comment, or shows its saved text. */
  setMode(shown: ShownComment, mode: vscode.CommentMode, body?: string): void {
    const thread = this.threads.find((t) => t.comments[0] === shown);
    if (thread) {
      thread.comments = [new ShownComment(shown.comment, mode, body)]; // VS Code only sees a new comment
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    }
  }

  /** Deletes a comment if its file has no unsaved edits. */
  async delete(comment: Comment): Promise<void> {
    checkSaved(comment.path);
    await this.send(comment, '');
  }

  /** Goes back to the list if the user came from there. */
  private async goBack(): Promise<void> {
    if (this.fromList) {
      this.fromList = false;
      await vscode.commands.executeCommand('rv.changes.focus');
    }
  }

  /** Sends the text of a comment to rv. An empty text deletes the comment. */
  private send(place: Place, text: string): Promise<void> {
    return this.server.request('rv/comment', {
      uri: vscode.Uri.file(place.path).toString(),
      range: { start: { line: place.start, character: 0 }, end: { line: place.end, character: 0 } },
      text,
    });
  }

  /** Lets the user comment on a file. A new provider makes VS Code ask for the lines again, and this waits for it. */
  private allow(path: string): Promise<void> {
    this.allowed = path;
    return new Promise((resolve) => {
      setTimeout(resolve, 1000); // the limit, if VS Code does not ask
      this.controller.commentingRangeProvider = {
        provideCommentingRanges: (document) => {
          if (document.uri.fsPath === path) {
            setTimeout(resolve, 100); // VS Code still has to receive the answer
          }
          return this.ranges(document);
        },
      };
    });
  }

  /** Returns where VS Code shows a "+" for comments: next to all lines of the files in the review. */
  private ranges(document: vscode.TextDocument): vscode.Range[] {
    const { scheme, fsPath } = document.uri;
    const commentable = scheme === 'file' && (this.review.file(fsPath) || fsPath === this.allowed);
    return commentable ? [new vscode.Range(0, 0, lastLine(document), 0)] : [];
  }

  /** Creates the thread of a comment. The user can change the comment, but not reply to it. */
  private thread(comment: Comment): vscode.CommentThread {
    const range = new vscode.Range(comment.start, 0, Math.max(comment.end - 1, comment.start), Number.MAX_SAFE_INTEGER);
    const thread = this.controller.createCommentThread(vscode.Uri.file(comment.path), range, [new ShownComment(comment)]);
    thread.canReply = false;
    thread.label = 'Comment for the agent';
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return thread;
  }
}
