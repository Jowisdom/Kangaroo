const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ARCH_NAMES = new Map([
  [0, 'ia32'],
  [1, 'x64'],
  [2, 'armv7l'],
  [3, 'arm64'],
]);

const CANVAS_TARGETS = {
  darwin: {
    x64: '@napi-rs/canvas-darwin-x64',
    arm64: '@napi-rs/canvas-darwin-arm64',
  },
  linux: {
    x64: '@napi-rs/canvas-linux-x64-gnu',
    arm64: '@napi-rs/canvas-linux-arm64-gnu',
  },
  win32: {
    x64: '@napi-rs/canvas-win32-x64-msvc',
    arm64: '@napi-rs/canvas-win32-arm64-msvc',
  },
};

function normalizeArch(arch) {
  if (typeof arch === 'string') {
    return arch;
  }
  return ARCH_NAMES.get(arch) || String(arch);
}

function packagePath(packageName) {
  return path.join(process.cwd(), 'node_modules', ...packageName.split('/'));
}

function cleanSidecars(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return;
  }

  const stack = [rootDir];
  while (stack.length) {
    const currentDir = stack.pop();
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.name.startsWith('._') || entry.name === '.DS_Store') {
        fs.rmSync(entryPath, { force: true });
      }
    }
  }
}

function getCanvasTarget(context) {
  const platformName = context?.electronPlatformName;
  const archName = normalizeArch(context?.arch);
  const packageName = CANVAS_TARGETS[platformName]?.[archName];

  if (!packageName) {
    return null;
  }

  return {
    archName,
    packageName,
    packageDir: packagePath(packageName),
    binaryName: `skia.${packageName.replace('@napi-rs/canvas-', '')}.node`,
  };
}

function getCanvasVersion() {
  const canvasPackagePath = packagePath('@napi-rs/canvas/package.json');
  if (!fs.existsSync(canvasPackagePath)) {
    return null;
  }

  const canvasPackage = JSON.parse(fs.readFileSync(canvasPackagePath, 'utf8'));
  return canvasPackage.optionalDependencies?.['@napi-rs/canvas-win32-arm64-msvc'] || canvasPackage.version;
}

function hasNativeBinary(target) {
  return fs.existsSync(path.join(target.packageDir, target.binaryName));
}

function getPackagedResourcesDir(context) {
  if (!context?.appOutDir) {
    return null;
  }

  const directResourcesDir = path.join(context.appOutDir, 'resources');
  if (fs.existsSync(directResourcesDir)) {
    return directResourcesDir;
  }

  if (context.electronPlatformName === 'darwin' && fs.existsSync(context.appOutDir)) {
    const appBundle = fs.readdirSync(context.appOutDir, { withFileTypes: true })
      .find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
    if (appBundle) {
      const macResourcesDir = path.join(context.appOutDir, appBundle.name, 'Contents', 'Resources');
      if (fs.existsSync(macResourcesDir)) {
        return macResourcesDir;
      }
    }
  }

  return null;
}

function ensureTargetCanvasPackage(context) {
  const target = getCanvasTarget(context);
  const version = getCanvasVersion();
  if (!target || !version) {
    return;
  }

  if (hasNativeBinary(target)) {
    return;
  }

  const cacheDir = path.join(os.tmpdir(), 'kangaroo-native-deps');
  const extractDir = path.join(cacheDir, `${target.packageName.replace(/[\/@]/g, '-')}-${version}`);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packOutput = execFileSync(
    npmCommand,
    ['pack', '--silent', `${target.packageName}@${version}`, '--pack-destination', cacheDir],
    { encoding: 'utf8' }
  );
  const tarballName = packOutput.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!tarballName) {
    throw new Error(`Failed to download ${target.packageName}@${version}`);
  }

  const tarballPath = path.isAbsolute(tarballName) ? tarballName : path.join(cacheDir, tarballName);
  execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir], { stdio: 'inherit' });

  const extractedPackageDir = path.join(extractDir, 'package');
  fs.rmSync(target.packageDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target.packageDir), { recursive: true });
  fs.cpSync(extractedPackageDir, target.packageDir, { recursive: true });
  cleanSidecars(target.packageDir);

  if (!hasNativeBinary(target)) {
    throw new Error(`Installed ${target.packageName}, but ${target.binaryName} is missing`);
  }
}

function prunePackagedCanvasPackages(context) {
  const target = getCanvasTarget(context);
  const resourcesDir = getPackagedResourcesDir(context);
  if (!target || !resourcesDir) {
    return;
  }

  const napiRoot = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    '@napi-rs'
  );
  if (!fs.existsSync(napiRoot)) {
    return;
  }

  const keepName = target.packageName.replace('@napi-rs/', '');
  for (const entry of fs.readdirSync(napiRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('canvas-') && entry.name !== keepName) {
      fs.rmSync(path.join(napiRoot, entry.name), { recursive: true, force: true });
    }
  }

  cleanSidecars(napiRoot);
  const unexpectedPackages = fs.readdirSync(napiRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('canvas-') && entry.name !== keepName)
    .map((entry) => entry.name);
  if (unexpectedPackages.length) {
    throw new Error(`Packaged app contains canvas binaries for other targets: ${unexpectedPackages.join(', ')}`);
  }
  const packagedBinaryPath = path.join(napiRoot, keepName, target.binaryName);
  if (!fs.existsSync(packagedBinaryPath)) {
    throw new Error(`Packaged ${target.packageName} is missing ${target.binaryName}`);
  }
}

module.exports = {
  ensureTargetCanvasPackage,
  prunePackagedCanvasPackages,
};
