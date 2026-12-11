const path = require('path');
const stripAppleDouble = require('./strip-appledouble');
const { ensureTargetCanvasPackage } = require('./prepare-native-deps');

async function cleanSourceSidecars(context) {
  const projectDir = context?.packager?.projectDir || process.cwd();
  await stripAppleDouble({ outDir: path.join(projectDir, 'build') });
  await stripAppleDouble({ outDir: path.join(projectDir, 'scripts') });
}

function installNsisArchiveCleanup(context) {
  if (context?.electronPlatformName !== 'win32' || !Array.isArray(context?.targets)) {
    return;
  }

  for (const target of context.targets) {
    if (!target || typeof target.buildAppPackage !== 'function' || target.__kangarooArchiveCleanupInstalled) {
      continue;
    }

    const buildAppPackage = target.buildAppPackage.bind(target);
    target.buildAppPackage = async function buildCleanAppPackage(appOutDir, arch) {
      await stripAppleDouble({ appOutDir, outDir: target.outDir });
      return buildAppPackage(appOutDir, arch);
    };
    target.__kangarooArchiveCleanupInstalled = true;
  }
}

module.exports = async function electronBuilderBeforePack(context) {
  process.env.COPYFILE_DISABLE = '1';
  process.env.COPY_EXTENDED_ATTRIBUTES_DISABLE = '1';

  await cleanSourceSidecars(context);
  ensureTargetCanvasPackage(context);
  installNsisArchiveCleanup(context);
};
