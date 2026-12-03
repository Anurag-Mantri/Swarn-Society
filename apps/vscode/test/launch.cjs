const { runTests } = require('@vscode/test-electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'swarmroom-extension-'));
  const folder = path.join(root, 'checkout');
  const profile = path.join(root, 'profile');
  try {
    await fs.mkdir(folder);
    await fs.mkdir(path.join(root, 'github'));
    const cli = path.join(root, 'github', 'cli.js');
    await fs.writeFile(cli, `require('node:fs').writeFileSync(require('node:path').join(__dirname, '../invocation'), JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({repository:'example/repo', branch:'snapshot', state:'unpublished', localHead:null,
        remoteHead:null, checkoutHead:null, checkoutIncluded:null, ahead:null, behind:null}));`);
    await fs.mkdir(path.join(profile, 'User'), { recursive: true });
    await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
      'swarmroom.snapshotStatus.daemonCli': cli, 'swarmroom.snapshotStatus.appId': '1',
      'swarmroom.snapshotStatus.installationId': '2', 'swarmroom.snapshotStatus.repositoryId': '3',
      'swarmroom.snapshotStatus.workspaceId': 'be83568a-7a21-44fa-b662-2712f07ca7f3',
    }));
    await runTests({
      version: '1.96.4',
      extensionDevelopmentPath: path.resolve(__dirname, '..'),
      extensionTestsPath: path.join(__dirname, 'smoke.cjs'),
      launchArgs: [folder, '--user-data-dir', profile, '--extensions-dir', path.join(root, 'extensions'),
        '--disable-workspace-trust', '--disable-gpu'],
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
