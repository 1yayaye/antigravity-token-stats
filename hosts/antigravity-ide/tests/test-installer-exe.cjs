const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { MARKER_IDE_MAIN_HOOK } = require('../../../src/injection-contract.cjs');

const root = path.resolve(__dirname, '../../..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const exePath = path.join(root, 'dist-release', `antigravity-ide-token-stats-v${pkg.version}-setup.exe`);
const distDir = path.join(root, 'hosts', 'antigravity-ide', 'dist');
const assetNames = [
  'antigravity-stats-ide-bundle.js',
  'quota-service.cjs',
  'aggregate-stats.cjs',
  'injection-contract.cjs',
  'loader.cjs',
];

assert.ok(fs.existsSync(exePath), `Missing compiled IDE installer: ${exePath}`);

const run = (...args) => spawnSync(exePath, args, { encoding: 'utf8', windowsHide: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antitoken-ide-exe-'));
const installDir = path.join(tmp, 'Antigravity IDE');
const appDir = path.join(installDir, 'resources', 'app');
const mainPath = path.join(appDir, 'out', 'main.js');
const backupPath = `${mainPath}.antitoken-backup`;
const targetAssets = path.join(appDir, 'out', 'antitoken');
const pristine = Buffer.from('\ufeff// native ESM fixture\r\nexport const original = true;\r\n');

fs.mkdirSync(path.dirname(mainPath), { recursive: true });
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
  name: 'Antigravity IDE',
  main: './out/main.js',
  type: 'module',
}));
fs.writeFileSync(mainPath, pristine);

try {
  // 1. Inspect clean target
  let res = run('--inspect', '--dir', installDir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /valid=True/);
  assert.match(res.stdout, /patched=False/);

  // 2. First install
  res = run('--install', '--dir', installDir);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readFileSync(backupPath), pristine, 'backup must match pristine bytes');
  const hook = Buffer.from(`// ${MARKER_IDE_MAIN_HOOK}\nimport './antitoken/loader.cjs';\n`);
  const expectedPatched = Buffer.concat([hook, pristine]);
  assert.deepEqual(fs.readFileSync(mainPath), expectedPatched, 'main.js must equal hook + pristine');
  for (const name of assetNames) {
    assert.deepEqual(
      fs.readFileSync(path.join(targetAssets, name)),
      fs.readFileSync(path.join(distDir, name)),
      `embedded asset ${name} must match built dist byte-for-byte`
    );
  }

  // 3. Repeat install preserves backup and does not duplicate hook
  res = run('--install', '--dir', installDir);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readFileSync(mainPath), expectedPatched);
  assert.deepEqual(fs.readFileSync(backupPath), pristine);

  // 4. Foreign edit is refused on both install and uninstall
  fs.writeFileSync(mainPath, Buffer.concat([expectedPatched, Buffer.from('// foreign\n')]));
  assert.notEqual(run('--install', '--dir', installDir).status, 0);
  assert.notEqual(run('--uninstall', '--dir', installDir).status, 0);
  fs.writeFileSync(mainPath, expectedPatched);

  // 5. Uninstall restores exact pristine bytes and preserves unrelated files + backup
  fs.writeFileSync(path.join(targetAssets, 'keep.txt'), 'keep');
  res = run('--uninstall', '--dir', installDir);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readFileSync(mainPath), pristine);
  assert.equal(fs.readFileSync(path.join(targetAssets, 'keep.txt'), 'utf8'), 'keep');
  for (const name of assetNames) {
    assert.equal(fs.existsSync(path.join(targetAssets, name)), false);
  }
  assert.deepEqual(fs.readFileSync(backupPath), pristine);

  // 6. Wrong app manifest is refused
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
    name: 'Antigravity',
    main: './out/main.js',
    type: 'module',
  }));
  assert.notEqual(run('--install', '--dir', installDir).status, 0);

  console.log(`IDE setup .exe verified: ${path.basename(exePath)}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
