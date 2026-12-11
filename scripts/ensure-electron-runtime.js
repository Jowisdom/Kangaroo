const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function getCacheZipPath(platformName, arch, version) {
  return path.join(os.homedir(), 'Library', 'Caches', 'kangaroo-electron', `electron-v${version}-${platformName}-${arch}.zip`);
}

function normalizeArch(arch) {
  if (typeof arch === 'string') {
    return arch;
  }

  switch (arch) {
    case 0:
      return 'ia32';
    case 1:
      return 'x64';
    case 2:
      return 'armv7l';
    case 3:
      return 'arm64';
    default:
      return String(arch);
  }
}

function extractRuntime(zipPath, runtimeName, appOutDir) {
  execFileSync('unzip', ['-o', '-q', zipPath, runtimeName, '-d', appOutDir], {
    stdio: 'inherit',
  });
}

function ensureRuntimeFiles(zipPath, appOutDir, runtimeFiles) {
  const missingFiles = runtimeFiles.filter((fileName) => !fs.existsSync(path.join(appOutDir, fileName)));
  if (!missingFiles.length) {
    return;
  }

  for (const fileName of missingFiles) {
    try {
      execFileSync('unzip', ['-o', '-q', zipPath, fileName, '-d', appOutDir], {
        stdio: 'inherit',
      });
    } catch (error) {
      console.log(`Skipping optional runtime file ${fileName}: ${error.message}`);
    }
  }
}

function downloadElectronZip(version, platformName, arch, zipPath) {
  const url = `https://github.com/electron/electron/releases/download/v${version}/electron-v${version}-${platformName}-${arch}.zip`;
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  execFileSync('curl', ['-L', '--fail', '--retry', '3', '--retry-delay', '2', '-o', zipPath, url], {
    stdio: 'inherit',
  });
}

module.exports = async function ensureElectronRuntime(context) {
  const { appOutDir, electronPlatformName, arch, packager } = context;
  const archName = normalizeArch(arch);

  if (electronPlatformName !== 'linux' && electronPlatformName !== 'win32') {
    return;
  }

  const packageJson = require('../package.json');
  const version = String(packager.config.electronVersion || packageJson.devDependencies?.electron || '41.3.0').replace(/^[^\d]*/, '');
  const zipPath = getCacheZipPath(electronPlatformName, archName, version);
  const runtimeName = electronPlatformName === 'win32' ? 'electron.exe' : 'electron';
  const runtimePath = path.join(appOutDir, runtimeName);
  const runtimeExtras = electronPlatformName === 'win32'
    ? (archName === 'ia32'
      ? [
          'snapshot_blob.bin',
          'v8_context_snapshot.bin',
          'vk_swiftshader.dll',
          'vk_swiftshader_icd.json',
          'vulkan-1.dll',
          'd3dcompiler_47.dll'
        ]
      : [
        'snapshot_blob.bin',
        'v8_context_snapshot.bin',
        'vk_swiftshader.dll',
        'vk_swiftshader_icd.json',
        'vulkan-1.dll',
        'd3dcompiler_47.dll',
        'dxil.dll'
      ])
    : electronPlatformName === 'linux'
      ? [
          'snapshot_blob.bin',
          'v8_context_snapshot.bin',
          'libffmpeg.so',
          'libEGL.so',
          'libGLESv2.so',
          'libvk_swiftshader.so',
          'libvulkan.so.1',
          'vk_swiftshader_icd.json'
        ]
      : [];

  if (fs.existsSync(runtimePath)) {
    ensureRuntimeFiles(zipPath, appOutDir, runtimeExtras);
    return;
  }

  if (!fs.existsSync(zipPath)) {
    console.log(`Downloading clean Electron zip for ${electronPlatformName}-${archName}`);
    downloadElectronZip(version, electronPlatformName, archName, zipPath);
  }

  console.log(`Restoring ${runtimeName} from ${zipPath}`);
  extractRuntime(zipPath, runtimeName, appOutDir);
  ensureRuntimeFiles(zipPath, appOutDir, runtimeExtras);

  if (!fs.existsSync(runtimePath)) {
    throw new Error(`Failed to restore ${runtimeName} into ${appOutDir}`);
  }

  if (electronPlatformName === 'linux') {
    fs.chmodSync(runtimePath, 0o755);
  }
};
