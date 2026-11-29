import * as fs from 'node:fs';
import * as path from 'node:path';
import { assert } from 'chai';

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

/** Error messages of `signal-polyfill`, which survive bundling and minifying. */
const POLYFILL_MARKERS = ['Detected cycle in computations', 'Wrong receiver type for Signal'];

const SIGNALS_LIBRARY = /signal/i;
const BUNDLE = /\.m?js$/;

describe('Packaging of the signals bridge', function () {
  it('lists no signals library outside devDependencies', function () {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) {
      const signals = Object.keys(pkg[field] ?? {}).filter((name) => SIGNALS_LIBRARY.test(name));
      assert.deepEqual(signals, [], field);
    }
  });

  it('builds bundles with the bridge and without a signals polyfill', function () {
    // Needs a build, as `make check` does first.
    if (!fs.existsSync(dist)) this.skip();

    const marker = fs.readFileSync(require.resolve('signal-polyfill'), 'utf8');
    for (const text of POLYFILL_MARKERS) assert.include(marker, text, 'the markers are still those of the polyfill');

    const bundles = fs.readdirSync(dist).filter((name) => BUNDLE.test(name));
    assert.includeMembers(bundles, ['skeletor.js', 'skeletor.min.js', 'skeletor.esm.js', 'skeletor.node.mjs']);
    for (const name of bundles) {
      const code = fs.readFileSync(path.join(dist, name), 'utf8');
      assert.include(code, 'createSignals', name);
      for (const text of POLYFILL_MARKERS) assert.notInclude(code, text, name);
    }
  });
});
