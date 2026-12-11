const fs = require('fs');
const path = require('path');

function fail(message) {
  throw new Error(message);
}

const root = path.resolve(__dirname, '..');
const packageJsonPath = path.join(root, 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

const expectedAppId = 'com.wisdom.kangaroo';
const expectedHelperId = `${expectedAppId}.copy-file-to-clipboard`;
const expectedHelperPlistPath = path.join(root, 'build', 'copy-file-to-clipboard.app', 'Contents', 'Info.plist');
const expectedHelperTemplatePath = path.join(root, 'scripts', 'build-mac-clipboard-helper.js');

if (packageJson.build?.appId !== expectedAppId) {
  fail(`Expected build.appId to be ${expectedAppId}, got ${packageJson.build?.appId || '(missing)'}`);
}

if (!packageJson.scripts?.start || !packageJson.scripts?.dist) {
  fail('Expected start and dist scripts to exist');
}

if (!Array.isArray(packageJson.build?.files) || !packageJson.build.files.includes('bundle-storage.js')) {
  fail('Expected bundle-storage.js to be included in packaged application files');
}

if (!fs.existsSync(expectedHelperTemplatePath)) {
  fail('Missing macOS clipboard helper template script');
}

if (!fs.existsSync(expectedHelperPlistPath)) {
  fail('Missing packaged clipboard helper Info.plist');
}

const helperPlist = fs.readFileSync(expectedHelperPlistPath, 'utf8');
if (!helperPlist.includes(expectedHelperId)) {
  fail(`Expected clipboard helper plist to include ${expectedHelperId}`);
}

const helperScript = fs.readFileSync(expectedHelperTemplatePath, 'utf8');
if (!helperScript.includes(expectedHelperId)) {
  fail(`Expected clipboard helper builder script to include ${expectedHelperId}`);
}

console.log('Smoke check passed.');
