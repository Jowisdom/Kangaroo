const fs = require('fs');
const path = require('path');

function removeAppleDoubleFiles(rootDir) {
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
        continue;
      }

      if (entry.name.startsWith('._') || entry.name === '.DS_Store') {
        try {
          fs.unlinkSync(entryPath);
        } catch {
          // Ignore cleanup failures so packaging can continue.
        }
      }
    }
  }
}

module.exports = async function stripAppleDouble(context) {
  const roots = new Set();

  if (context?.appOutDir) {
    roots.add(path.resolve(context.appOutDir));
    const parentDir = path.dirname(path.resolve(context.appOutDir));
    if (parentDir && parentDir !== path.resolve(context.appOutDir)) {
      roots.add(parentDir);
    }
  }
  if (context?.outDir) {
    roots.add(path.resolve(context.outDir));
  }
  if (context?.outputDirectory) {
    roots.add(path.resolve(context.outputDirectory));
  }
  if (Array.isArray(context?.artifactPaths)) {
    for (const artifactPath of context.artifactPaths) {
      if (artifactPath) {
        roots.add(path.dirname(path.resolve(artifactPath)));
      }
    }
  }

  for (const rootDir of roots) {
    removeAppleDoubleFiles(rootDir);
  }
};
