#!/usr/bin/env node
/**
 * Release Packaging Script for Antigravity IDE Token Stats
 *
 * Produces a single zero-dependency Windows GUI+CLI installer (.exe):
 * - Builds the IDE UI bundle and native host runtime assets
 * - Exports contract.json from src/injection-contract.cjs
 * - Compiles the C# WinForms (net48) standalone installer with embedded assets
 * - Writes dist-release/antigravity-ide-token-stats-v<version>-setup.exe
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..', '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const contract = require(path.join(projectRoot, 'src', 'injection-contract.cjs'));

const ideHostDir = path.join(projectRoot, 'hosts', 'antigravity-ide');
const ideDistDir = path.join(ideHostDir, 'dist');
const installerDir = path.join(ideHostDir, 'installer');
const embeddedDir = path.join(installerDir, 'EmbeddedAssets');

const assetNames = [
  'antigravity-stats-ide-bundle.js',
  'quota-service.cjs',
  'aggregate-stats.cjs',
  'injection-contract.cjs',
  'loader.cjs',
];

console.log('======================================================');
console.log(`Packaging IDE Installer (.exe): ${pkg.name} v${pkg.version}`);
console.log('======================================================\n');

// 1. Build IDE bundle and native host
if (!process.argv.includes('--skip-build')) {
  console.log('[1/3] Building IDE UI bundle and native host...');
  execFileSync(process.execPath, [path.join(projectRoot, 'scripts', 'build-bundle-ide.cjs')], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [path.join(projectRoot, 'scripts', 'build-host-ide.cjs')], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
} else {
  console.log('[1/3] Skipping IDE build (--skip-build)...');
}

// 2. Stage embedded assets for C# compilation
fs.rmSync(embeddedDir, { recursive: true, force: true });
fs.mkdirSync(embeddedDir, { recursive: true });

fs.writeFileSync(
  path.join(embeddedDir, 'contract.json'),
  JSON.stringify({ version: pkg.version, MARKER_IDE_MAIN_HOOK: contract.MARKER_IDE_MAIN_HOOK }, null, 2),
  'utf8'
);

for (const name of assetNames) {
  const src = path.join(ideDistDir, name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing built IDE runtime asset: ${src}`);
  }
  fs.copyFileSync(src, path.join(embeddedDir, name));
}

// 3. Compile C# WinForms single-file installer
console.log('\n[2/3] Compiling AntiTokenIdeSetup.exe (net48 WinForms)...');
const csprojPath = path.join(installerDir, 'AntiTokenIdeSetup.csproj');
execFileSync(
  'dotnet',
  ['build', csprojPath, '-c', 'Release', `-p:Version=${pkg.version}`],
  { cwd: projectRoot, stdio: 'inherit' }
);

const compiledExe = path.join(installerDir, 'bin', 'Release', 'net48', 'AntiTokenIdeSetup.exe');
if (!fs.existsSync(compiledExe)) {
  throw new Error(`Expected compiled installer at ${compiledExe}`);
}

// 4. Write release artifact to dist-release/
console.log('\n[3/3] Writing IDE installer to dist-release/...');
const distReleaseDir = path.join(projectRoot, 'dist-release');
fs.mkdirSync(distReleaseDir, { recursive: true });

const exeName = `antigravity-ide-token-stats-v${pkg.version}-setup.exe`;
const releaseExePath = path.join(distReleaseDir, exeName);
fs.copyFileSync(compiledExe, releaseExePath);

const sizeMb = (fs.statSync(releaseExePath).size / (1024 * 1024)).toFixed(2);
console.log('\n======================================================');
console.log('IDE installer created successfully!');
console.log(`  File: ${releaseExePath}`);
console.log(`  Size: ${sizeMb} MB`);
console.log('======================================================\n');
