# rv for VS Code

This extension shows an [rv](https://github.com/iainmacpherson-workspace/rv-core) review in VS Code.

![A comparison with old text, new text and a comment, next to the list of changes](images/review.png)

## Install

You need:

- VS Code 1.90 or later, or an editor that is based on it.
- [Node.js](https://nodejs.org) 18 or later, which builds the extension.
- [Go](https://go.dev/doc/install), which builds the program `rv`.

1. In the folder of this repository, build the extension and install it:

   ```sh
   npm install
   npm run package
   code --install-extension rv-*.vsix
   ```

2. Open the folder of your project in VS Code, and click the rv icon in the activity bar. If `rv` is not installed, click **Install rv**. To update it later, use the command **rv: Install or Update the Program rv**.
3. Add the settings for your agent. The [README of rv](https://github.com/iainmacpherson-workspace/rv-core#install) shows them. Then start the agent again.
4. Run the command **rv: Check the Settings of the Agent**. It tells you if something is missing.

## Use

Start your agent in the folder that is open in VS Code. If the workspace has more than one folder, use the first one. When the agent stops, VS Code tells you, and the list in the activity bar shows the changes. The [README of rv](https://github.com/iainmacpherson-workspace/rv-core#the-review) explains the rules of a review.

A change opens in a comparison, where you can also edit the agent's text. To see the old and the new text below each other, turn off the setting **Diff Editor: Render Side By Side**. In the normal file, the old text is in the hover of a change.

The buttons to accept and revert are in the list, above each change in the file, and in the title of the editor. The buttons in the title are for the change at the cursor. Deleted lines belong to the line below them. To undo a revert, undo it in the editor and save the file.

To write a comment, click the `+` next to a line. If deleted lines belong to this line, the comment is for them. In a file without changes, use the command **rv: Comment on the Lines**.

When you are done, click **Submit to the Agent** at the top of the list.

## Keys

The list has these keys:

| Key | Action |
| --- | --- |
| Up, Down | Show the entry in the code |
| Enter | Go to the code |
| `a` | Accept. On a file: all its changes |
| `r` | Revert. On a file: all its changes |
| `c` | Comment. On a comment: change it |
| `d` | Delete the comment |
| `s` | Submit to the agent |

The extension sets no keys for the code. You can copy this example to your `keybindings.json`:

```json
[
  { "key": "ctrl+' ctrl+'", "command": "rv.list" },
  { "key": "ctrl+' n", "command": "rv.next" },
  { "key": "ctrl+' p", "command": "rv.previous" },
  { "key": "ctrl+' a", "command": "rv.accept" },
  { "key": "ctrl+' shift+a", "command": "rv.acceptFile" },
  { "key": "ctrl+' r", "command": "rv.revert" },
  { "key": "ctrl+' shift+r", "command": "rv.revertFile" },
  { "key": "ctrl+' c", "command": "rv.comment" },
  { "key": "ctrl+' s", "command": "rv.submit" },
  { "key": "ctrl+' t", "command": "rv.toggle" }
]
```

## Tests

Run the tests with `npm test`. They open VS Code windows, and they use the `rv` in your `PATH`. To use a different one, write its path in the environment variable `RV`.
