import * as vscode from 'vscode';
import { count, splitLines } from './text';

/** Whole lines of a file, counted from 0. End is the line after the last one. */
export interface Place {
  path: string;
  start: number;
  end: number;
}

export interface Change extends Place {
  kind: 'change';
  id: number;
  old: string;
}

export interface Comment extends Place {
  kind: 'comment';
  text: string;
}

export interface FileReview {
  kind: 'file';
  path: string;
  /** The agent created the file. */
  created: boolean;
  changes: Change[];
  comments: Comment[];
}

interface LineRange {
  start: { line: number };
  end: { line: number };
}

export interface ChangesParams {
  uri: string;
  created: boolean;
  changes: { id: number; range: LineRange; oldText: string }[];
  comments: { range: LineRange; text: string }[];
}

export interface StatusParams {
  working: boolean;
  notReviewable: { uri: string; reason: string }[];
}

/** Returns the path of a URI from rv. */
function toPath(uri: string): string {
  return vscode.Uri.parse(uri).fsPath;
}

/** The review as rv last sent it. */
export class Review {
  /** Undefined until rv has sent it. */
  working: boolean | undefined;
  notReviewable: { path: string; reason: string }[] = [];
  private readonly byPath = new Map<string, FileReview>();
  private readonly updated = new vscode.EventEmitter<void>();
  readonly onUpdate = this.updated.event;

  /** Forgets the review when rv ends. */
  reset(): void {
    this.working = undefined;
    this.notReviewable = [];
    this.byPath.clear();
    this.updated.fire();
  }

  /** Stores the review of one file. rv sends the status last, so only the status starts an update. */
  setChanges(params: ChangesParams): void {
    const path = toPath(params.uri);
    const place = (range: LineRange) => ({ path, start: range.start.line, end: range.end.line });
    const file: FileReview = {
      kind: 'file',
      path,
      created: params.created,
      changes: params.changes.map((c) => ({ kind: 'change', id: c.id, old: c.oldText, ...place(c.range) })),
      comments: params.comments.map((c) => ({ kind: 'comment', text: c.text, ...place(c.range) })),
    };
    if (file.changes.length + file.comments.length > 0) {
      this.byPath.set(path, file);
    } else {
      this.byPath.delete(path);
    }
  }

  /** Stores the status and starts an update. */
  setStatus(params: StatusParams): void {
    this.working = params.working;
    this.notReviewable = params.notReviewable.map((f) => ({ path: toPath(f.uri), reason: f.reason }));
    this.updated.fire();
  }

  /** Returns the review of a file, if it has changes or comments. */
  file(path: string): FileReview | undefined {
    return this.byPath.get(path);
  }

  /** Returns the files in the review, in alphabetical order. */
  files(): FileReview[] {
    return [...this.byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Returns all open changes, in the order of the files and lines. */
  changes(): Change[] {
    return this.files().flatMap((file) => file.changes);
  }

  /** Returns the size of the review, for example "3 changes in 2 files". */
  summary(): string {
    const files = this.files().filter((file) => file.changes.length > 0);
    return `${count(this.changes().length, 'change')} in ${count(files.length, 'file')}`;
  }

  /** Returns the change at a line. Deleted lines belong to the line below them, or to the last line. */
  changeAt(path: string, line: number, lineCount: number): Change | undefined {
    const changes = this.file(path)?.changes ?? [];
    return (
      changes.find((c) => c.start <= line && line < c.end) ??
      changes.find((c) => c.start === c.end && Math.min(c.start, lineCount - 1) === line)
    );
  }

  /** Returns the line in the file for a line of the old text. For replaced or deleted lines, it is the start of the change. */
  lineOf(path: string, oldLine: number): number {
    let line = oldLine;
    for (const change of this.file(path)?.changes ?? []) {
      const old = splitLines(change.old).length;
      if (line < change.start) {
        break;
      }
      if (line < change.start + old) {
        return change.start;
      }
      line += change.end - change.start - old;
    }
    return line;
  }

  /** Returns the comment at a line, if there is one. */
  commentAt(path: string, line: number): Comment | undefined {
    return this.file(path)?.comments.find((c) => c.start <= line && line < Math.max(c.end, c.start + 1));
  }

  /** Returns the first change after a line. After the last change, it returns the first one. */
  changeAfter(path: string, line: number): Change | undefined {
    const all = this.changes();
    return all.find((c) => c.path > path || (c.path === path && c.start > line)) ?? all[0];
  }

  /** Returns the last change before a line. Before the first change, it returns the last one. */
  changeBefore(path: string, line: number): Change | undefined {
    const all = this.changes().reverse();
    return all.find((c) => c.path < path || (c.path === path && c.start < line)) ?? all[0];
  }

  /** Waits for the next update. */
  next(): Promise<void> {
    return new Promise((resolve) => {
      const subscription = this.onUpdate(() => {
        subscription.dispose();
        resolve();
      });
    });
  }
}
