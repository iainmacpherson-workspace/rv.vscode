import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { Change, Comment, FileReview, Review } from './review';
import { Server } from './server';
import { count, readText, splitLines } from './text';

/** A file that rv cannot review. Without a path, it is the heading above these files. */
interface NotReviewable {
  kind: 'notReviewable';
  path?: string;
  reason?: string;
}

export type Entry = FileReview | Change | Comment | NotReviewable;

/** Returns an icon, with a color of the theme if there is one. */
function icon(name: string, color?: string): vscode.ThemeIcon {
  return new vscode.ThemeIcon(name, color ? new vscode.ThemeColor(color) : undefined);
}

/** Returns the first line with text, to say what a change is about. */
function summary(change: Change, lines: string[]): string {
  const line = [...lines.slice(change.start, change.end), ...splitLines(change.old)].find((l) => l.trim());
  return line ? line.trim().replace(/\s+/g, ' ') : '(empty)';
}

export class List implements vscode.TreeDataProvider<Entry> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view = vscode.window.createTreeView<Entry>('rv.changes', { treeDataProvider: this });

  constructor(
    private readonly review: Review,
    private readonly server: Server,
  ) {}

  /** Starts to follow the review. The result stops it. */
  register(): vscode.Disposable {
    return vscode.Disposable.from(
      this.view,
      this.review.onUpdate(() => this.update()),
    );
  }

  /** Returns the selected entry, if there is one. */
  selected(): Entry | undefined {
    return this.view.selection[0];
  }

  /** Selects an entry and moves the focus to the list. */
  async select(entry: Entry): Promise<void> {
    await this.view.reveal(entry, { select: true, focus: true });
  }

  /** Shows the new state, and the number of changes at the icon. */
  update(): void {
    const changes = this.review.working === false ? this.review.changes().length : 0;
    this.view.badge = changes > 0 ? { value: changes, tooltip: `${count(changes, 'change')} to review` } : undefined;
    this.changed.fire();
  }

  /** Returns the entries below an entry. Without an entry, it returns the files. */
  getChildren(entry?: Entry): Entry[] {
    if (this.review.working !== false) {
      return [];
    }
    if (!entry) {
      const other: Entry[] = this.review.notReviewable.length > 0 ? [{ kind: 'notReviewable' }] : [];
      return [...this.review.files(), ...other];
    }
    if (entry.kind === 'file') {
      return [...entry.changes, ...entry.comments].sort((a, b) => a.start - b.start || a.kind.localeCompare(b.kind));
    }
    if (entry.kind === 'notReviewable' && !entry.path) {
      return this.review.notReviewable.map((f) => ({ kind: 'notReviewable', ...f }));
    }
    return [];
  }

  /** Returns the file of a change or a comment. VS Code needs it to select an entry. */
  getParent(entry: Entry): Entry | undefined {
    return entry.kind === 'change' || entry.kind === 'comment' ? this.review.file(entry.path) : undefined;
  }

  /** Returns how an entry looks. The label of a change is its text in the file. */
  async getTreeItem(entry: Entry): Promise<vscode.TreeItem> {
    const item = this.item(entry);
    item.contextValue = entry.kind;
    if (entry.kind === 'change') {
      item.label = summary(entry, splitLines(await readText(entry.path)));
    }
    item.command = { title: 'Show', command: 'rv.show', arguments: [entry] }; // without it, a selection folds the entry
    return item;
  }

  /** Returns the parts that are different for each kind of entry. */
  private item(entry: Entry): vscode.TreeItem {
    const { Expanded, None } = vscode.TreeItemCollapsibleState;
    switch (entry.kind) {
      case 'file': {
        const item = new vscode.TreeItem(vscode.Uri.file(entry.path), Expanded);
        const folder = nodePath.dirname(nodePath.relative(this.server.root ?? '', entry.path));
        item.id = entry.path;
        item.iconPath = vscode.ThemeIcon.File;
        item.description = [folder === '.' ? '' : folder, entry.created ? 'new file' : ''].filter(Boolean).join(' · ');
        return item;
      }
      case 'change': {
        const item = new vscode.TreeItem('', None);
        item.id = `change ${entry.id}`;
        item.description = `${entry.start + 1}`;
        item.iconPath = !entry.old
          ? icon('diff-added', 'gitDecoration.addedResourceForeground')
          : entry.start === entry.end
            ? icon('diff-removed', 'gitDecoration.deletedResourceForeground')
            : icon('diff-modified', 'gitDecoration.modifiedResourceForeground');
        return item;
      }
      case 'comment': {
        const item = new vscode.TreeItem(entry.text.split('\n')[0], None);
        item.id = `comment ${entry.path}:${entry.start}-${entry.end}`;
        item.description = entry.end > entry.start + 1 ? `${entry.start + 1}-${entry.end}` : `${entry.start + 1}`;
        item.tooltip = entry.text;
        item.iconPath = icon('comment');
        return item;
      }
      case 'notReviewable': {
        const item = new vscode.TreeItem(entry.path ? nodePath.basename(entry.path) : 'Not in the review', entry.path ? None : Expanded);
        item.iconPath = icon('warning');
        item.description = item.tooltip = entry.reason;
        return item;
      }
    }
  }
}
