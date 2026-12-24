import * as vscode from 'vscode';
import { inComparison } from './editors';
import { Change, Review } from './review';

/** Shows the changes in the editors. In a comparison, VS Code itself colors the lines. */
export class Drawing implements vscode.CodeLensProvider {
  visible = true;
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensesChanged.event;

  private readonly newLines = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    borderWidth: '0 0 0 1px', // high contrast themes have no background color for new lines
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('editorGutter.addedBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
  });
  private readonly deletedAbove = this.deletedLines('1px 0 0 0');
  private readonly deletedBelow = this.deletedLines('0 0 1px 0');
  private readonly position = vscode.window.createTextEditorDecorationType({
    after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') },
  });

  constructor(private readonly review: Review) {}

  /** Starts to show the changes. The result stops it. */
  register(): vscode.Disposable {
    return vscode.Disposable.from(
      this.newLines,
      this.deletedAbove,
      this.deletedBelow,
      this.position,
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
      this.review.onUpdate(() => this.drawAll()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.drawAll()),
      vscode.window.tabGroups.onDidChangeTabs(() => this.drawAll()),
      vscode.window.onDidChangeTextEditorSelection((e) => this.drawPosition(e.textEditor)),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('rv') && this.drawAll()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        vscode.window.visibleTextEditors.filter((editor) => editor.document === e.document).forEach((editor) => this.draw(editor));
      }),
    );
  }

  /** Hides the review in the code, or shows it again. */
  toggle(): void {
    this.visible = !this.visible;
    this.drawAll();
  }

  /** Returns the buttons above the changes. A file with unsaved edits has none. */
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.isDirty || !vscode.workspace.getConfiguration('rv').get('buttons')) {
      return [];
    }
    return this.changes(document).flatMap((change) => {
      const range = lineRange(document, change);
      const button = (title: string, command: string) =>
        new vscode.CodeLens(range, { title, command, arguments: [{ button: change }] });
      return [button('Accept', 'rv.accept'), button('Revert', 'rv.revert'), button('Compare', 'rv.compare')];
    });
  }

  /** Returns the changes to show in a document. There are none while the review is hidden or closed. */
  private changes(document: vscode.TextDocument): Change[] {
    const shown = this.visible && !this.review.working && document.uri.scheme === 'file';
    return (shown && this.review.file(document.uri.fsPath)?.changes) || [];
  }

  /** Marks the changes in all visible editors. */
  private drawAll(): void {
    vscode.window.visibleTextEditors.forEach((editor) => this.draw(editor));
    this.lensesChanged.fire();
  }

  /** Marks the changes in one editor. */
  private draw(editor: vscode.TextEditor): void {
    const { document } = editor;
    this.drawPosition(editor);
    const changes = inComparison(editor) ? [] : this.changes(document);
    if (document.isDirty && changes.length > 0) {
      return; // the places belong to the saved file, but the old marks move with the text
    }
    const mark = (type: vscode.TextEditorDecorationType, matches: (change: Change) => boolean) => {
      const marks = changes.filter(matches).map((c) => ({ range: lineRange(document, c), hoverMessage: hover(document, c) }));
      editor.setDecorations(type, marks);
    };
    const deleted = (c: Change) => c.start === c.end;
    const atEnd = (c: Change) => c.start >= document.lineCount;
    mark(this.newLines, (c) => !deleted(c));
    mark(this.deletedAbove, (c) => deleted(c) && !atEnd(c));
    mark(this.deletedBelow, (c) => deleted(c) && atEnd(c));
  }

  /** Shows which change is under the cursor, for example "1 of 3". */
  private drawPosition(editor: vscode.TextEditor): void {
    const { document } = editor;
    const here =
      !document.isDirty &&
      this.changes(document).length > 0 &&
      this.review.changeAt(document.uri.fsPath, editor.selection.active.line, document.lineCount);
    if (!here) {
      return editor.setDecorations(this.position, []);
    }
    const all = this.review.changes();
    const line = document.lineAt(lineRange(document, here).start.line);
    editor.setDecorations(this.position, [
      { range: line.range, renderOptions: { after: { contentText: `${all.indexOf(here) + 1} of ${all.length}` } } },
    ]);
  }

  /** Returns the mark for deleted lines: a line between the lines around them. */
  private deletedLines(borderWidth: string): vscode.TextEditorDecorationType {
    return vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderWidth,
      borderStyle: 'solid',
      borderColor: new vscode.ThemeColor('editorGutter.deletedBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    });
  }
}

/** Returns the lines of a change in a document. Deleted lines get the line that they belong to. */
function lineRange(document: vscode.TextDocument, change: Change): vscode.Range {
  const last = document.lineCount - 1;
  const start = Math.min(change.start, last);
  return new vscode.Range(start, 0, Math.min(Math.max(change.end - 1, start), last), 0);
}

/** Returns the hover of a change, if the change has old text. */
function hover(document: vscode.TextDocument, change: Change): vscode.MarkdownString | undefined {
  return change.old ? new vscode.MarkdownString('Old text:').appendCodeblock(change.old, document.languageId) : undefined;
}
