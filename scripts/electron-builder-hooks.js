const stripAppleDouble = require('./strip-appledouble');
const {
  ensureTargetCanvasPackage,
  prunePackagedCanvasPackages,
} = require('./prepare-native-deps');

module.exports = async function electronBuilderHooks(context) {
  process.env.COPYFILE_DISABLE = '1';
  process.env.COPY_EXTENDED_ATTRIBUTES_DISABLE = '1';

  ensureTargetCanvasPackage(context);
  prunePackagedCanvasPackages(context);
  await stripAppleDouble(context);
};
