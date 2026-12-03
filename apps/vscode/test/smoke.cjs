const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

exports.run = async () => {
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const invocation = path.join(folder, '..', 'invocation');
  const command = vscode.commands.executeCommand('swarmroom.snapshotStatus');
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await fs.stat(invocation).catch(() => null)) break;
    await delay(100);
  }
  assert.equal(vscode.extensions.getExtension('swarmroom.swarmroom-snapshot-status').isActive, true);
  assert.deepEqual(JSON.parse(await fs.readFile(invocation, 'utf8')),
    ['status', '1', '2', '3', 'be83568a-7a21-44fa-b662-2712f07ca7f3', folder]);
  // Notifications can stay open for the lifetime of the workbench.
  void command;
};
