'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Numeric components of a Node version. A leading "v" and any prerelease
 * tag are ignored; a component that is not a number counts as 0.
 */
function nodeParts(version) {
  const core = String(version == null ? '' : version).trim().replace(/^v/i, '').split('-')[0];
  if (!core) return [0];
  return core.split('.').map((part) => {
    const n = parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
}

/**
 * True when `version` is strictly older than `min`. Missing components count as 0.
 * A prerelease equal to `min` (22.12.0-rc.1 vs 22.12) is older. A prerelease of a
 * higher release (23.0.0-rc.0 vs 22.12) is not.
 */
function nodeIsOlderThan(version, min) {
  const raw = String(version == null ? '' : version).trim().replace(/^v/i, '');
  const prerelease = raw.includes('-');
  const got = nodeParts(version);
  const need = nodeParts(min);
  const n = Math.max(got.length, need.length);
  for (let i = 0; i < n; i++) {
    const a = got[i] || 0;
    const b = need[i] || 0;
    if (a !== b) return a < b;
  }
  return prerelease;
}

/** `>=22.12` → `22.12`. Falls back to the floor this CLI actually needs. */
function minNodeFromEngines(enginesNode) {
  const m = /^>=\s*v?(\d+\.\d+(?:\.\d+)?)/i.exec(String(enginesNode == null ? '' : enginesNode).trim());
  return m ? m[1] : '22.12';
}

function minimumNode() {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    // A bundle's __dirname is the bundle file, so ../package.json can be some
    // other package (the extension's, for example). Only this package's
    // engines field is the floor. Anything else keeps the known floor.
    if (!pkg || pkg.name !== 'autodev-cli') return '22.12';
    return minNodeFromEngines(pkg.engines && pkg.engines.node);
  } catch {
    return '22.12';
  }
}

function nodeTooOldMessage(version, min) {
  const floor = min || minimumNode();
  const have = version == null || version === '' ? 'unknown' : String(version);
  return `autodev requires Node.js ${floor} or newer (this Node.js is ${have}).\nUpgrade Node.js and try again.`;
}

/**
 * Exit 1 when this process is older than package.json `engines.node`.
 * Call this before loading the compiled CLI: htmlparser2 require()s domutils,
 * and domutils 4 is ESM-only, which Node can load from require() only since 22.12.
 */
function enforceSupportedNode(version) {
  const have = version == null ? process.versions.node : version;
  const min = minimumNode();
  if (nodeIsOlderThan(have, min)) {
    console.error(nodeTooOldMessage(have, min));
    process.exit(1);
  }
}

module.exports = {
  nodeParts,
  nodeIsOlderThan,
  minNodeFromEngines,
  minimumNode,
  nodeTooOldMessage,
  enforceSupportedNode,
};
