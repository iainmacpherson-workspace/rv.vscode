import * as vscode from 'vscode';
import { Actions, Target } from './actions';
import { Comments, ShownComment } from './comments';
import { Drawing } from './drawing';
import { OldText } from './editors';
import { List } from './list';
import { Review } from './review';
import { Server } from './server';
import { count } from './text';

let server: Server;

/** Tells the user when the agent is done, or when a review waits at the start. */
function newsTeller(review: Review): () => void {
  let wasWorking: boolean | undefined;
  return () => {
    const { working } = review;
    const before = wasWorking;
    wasWorking = working;
    const changes = review.changes().length;
    if (working !== false || before === false || (changes === 0 && !before)) {
      return;
    }
    const start = before ? 'The agent is done. ' : '';
    if (changes === 0) {
      vscode.window.showInformationMessage(`${start}There are no changes to review.`);
      return;
    }
    vscode.window.showInformationMessage(`${start}To review: ${review.summary()}.`, 'Show').then((button) => {
      if (button) {
        vscode.commands.executeCommand('rv.list');
      }
    });
  };
}

/** Installs rv from its main branch, and then starts it. */
async function install(): Promise<void> {
  const task = new vscode.Task(
    { type: 'process' },
    vscode.TaskScope.Workspace,
    'Install rv',
    'rv',
    new vscode.ProcessExecution('go', ['install', 'github.com/iainmacpherson-workspace/rv-core/cmd/rv@main'], {
      env: { GONOPROXY: 'github.com/iainmacpherson-workspace/*' }, // the proxy of Go can be behind the branch
    }),
  );
  const execution = await vscode.tasks.executeTask(task);
  const subscription = vscode.tasks.onDidEndTaskProcess(async (end) => {
    if (end.execution === execution) {
      subscription.dispose();
      if (end.exitCode === 0) {
        await vscode.commands.executeCommand('rv.start');
      }
    }
  });
}

/** Tells the user what is missing in the settings of the agent. */
async function check(): Promise<void> {
  const problems = await server.checkSettings();
  if (problems) {
    throw new Error(problems);
  }
  vscode.window.showInformationMessage('The settings of the agent are complete.');
}

/** Connects all parts and starts rv. The tests use the list that it returns. */
export async function activate(context: vscode.ExtensionContext): Promise<{ list: List }> {
  const review = new Review();
  server = new Server(review);
  const drawing = new Drawing(review);
  const comments = new Comments(review, server);
  const list = new List(review, server);
  const actions = new Actions(review, server, list, comments);
  const status = vscode.window.createStatusBarItem('rv.status', vscode.StatusBarAlignment.Left);
  status.name = 'rv';
  status.command = 'rv.list';

  /** Shows the state in the status bar, and tells the menus about it. */
  const update = () => {
    const open = server.running && review.working === false;
    const changes = open ? review.changes() : [];
    const state = server.missing ? 'missing' : !server.running ? 'stopped' : review.working ? 'working' : 'open';
    vscode.commands.executeCommand('setContext', 'rv.state', state);
    vscode.commands.executeCommand('setContext', 'rv.open', open);
    vscode.commands.executeCommand('setContext', 'rv.files', [...new Set(changes.map((c) => c.path))]);
    status.text = review.working ? '$(sync~spin) The agent works' : `$(git-pull-request) ${count(changes.length, 'change')} to review`;
    if (review.working || changes.length > 0) {
      status.show();
    } else {
      status.hide();
    }
  };

  const commands: Record<string, (target: never) => unknown> = {
    list: () => actions.openList(),
    next: () => actions.next(),
    previous: () => actions.previous(),
    accept: (target: Target) => actions.accept(target),
    acceptFile: (target: Target) => actions.acceptFile(target),
    revert: (target: Target) => actions.revert(target),
    revertFile: (target: Target) => actions.revertFile(target),
    comment: (target: Target) => actions.comment(target),
    compare: (target: Target) => actions.compare(target),
    submit: () => actions.submit(),
    toggle: () => {
      drawing.toggle();
      comments.visible = drawing.visible;
      comments.draw();
    },
    start: () => server.start(),
    stop: () => server.stop(),
    install,
    check,
    show: (target: Target) => actions.show(target, true),
    goToCode: (target: Target) => actions.show(target, false),
    saveComment: (reply: vscode.CommentReply) => comments.save(reply),
    editComment: (comment: ShownComment) => comments.setMode(comment, vscode.CommentMode.Editing),
    saveEditedComment: (comment: ShownComment) => comments.saveEdited(comment),
    cancelEdit: (comment: ShownComment) => comments.setMode(comment, vscode.CommentMode.Preview),
    deleteComment: (target: Target | ShownComment) =>
      target instanceof ShownComment ? comments.delete(target.comment) : actions.deleteComment(target),
  };
  const immediate = ['show', 'start', 'stop'];
  let last: Promise<void> = Promise.resolve();
  for (const [name, run] of Object.entries(commands)) {
    /** Runs the command. The user sees its errors. */
    const execute = async (target: unknown) => {
      try {
        await run(target as never);
      } catch (error) {
        vscode.window.showWarningMessage((error as Error).message);
        if (name === 'saveComment') {
          throw error; // VS Code then keeps the text in the field
        }
      }
    };
    /** Runs the command after the one before it, so that fast keys do not use an old selection. */
    const inOrder = (target: unknown) => {
      const result = last.then(() => execute(target));
      last = result.catch(() => {});
      return result;
    };
    context.subscriptions.push(vscode.commands.registerCommand(`rv.${name}`, immediate.includes(name) ? execute : inOrder));
  }

  context.subscriptions.push(
    status,
    new OldText(review).register(),
    drawing.register(),
    comments.register(),
    list.register(),
    review.onUpdate(update),
    review.onUpdate(newsTeller(review)),
    vscode.workspace.onDidSaveTextDocument((document) => document.uri.scheme === 'file' && server.saved(document.uri)),
    vscode.workspace.onDidDeleteFiles(({ files }) => files.forEach((uri) => server.saved(uri))),
    // Another editor can have the review of this project. Try again when the user comes back to this one.
    vscode.window.onDidChangeWindowState((window) => window.focused && server.autostart()),
  );
  update();
  await server.autostart();
  return { list };
}

/** Ends rv before VS Code closes. */
export function deactivate(): Promise<void> {
  return server.stop();
}
