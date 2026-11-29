/* global module */
import path from 'path';

export default function (config) {
  // Determine if we're running Mocha-only tests based on command line arguments
  const isMochaOnly = config.mochaOnly || process.argv.includes('--mocha-only');

  const configObj = {
    // base path that will be used to resolve all patterns (eg. files, exclude)
    basePath: '',
    // frameworks to use
    // available frameworks: https://npmjs.org/browse/keyword/karma-adapter
    frameworks: isMochaOnly ? ['mocha'] : ['qunit'],

    // list of files / patterns to load in the browser
    files: isMochaOnly
      ? [
          'test/localStorage.test.ts',
          'test/indexeddb.test.ts',
          'test/sessionStorage.test.ts',
          'test/signals.test.ts',
        ]
      : [
          'dist/skeletor.js',
          'src/**/*.ts',
          'test/setup/dom-setup.js',
          'test/collection.ts',
          'test/events.ts',
          'test/model.ts',
          'test/sync.ts',
          'test/noconflict.ts.ts',
        ],

    // list of files to exclude
    exclude: [],

    // preprocess matching files before serving them to the browser
    // available preprocessors: https://npmjs.org/browse/keyword/karma-preprocessor
    preprocessors: {
      'test/**/*.ts': ['webpack'],
    },
    webpack: {
      mode: 'development',
      devtool: 'inline-source-map',
      resolve: {
        extensions: ['.ts', '.js'],
      fallback: {
          'path': false,
          'fs': false,
          'util': false,
          'module': false,
          'node:module': false,
          'node:fs': false,
          'node:path': false,
          'node:sqlite': false,
        },
      },
      externals: isMochaOnly
        ? { './drivers/nodeSQLiteStorage': 'nodeSQLiteStorage' }
        : {
            'qunit': 'QUnit',
            './drivers/nodeSQLiteStorage': 'nodeSQLiteStorage',
          },
      module: {
        rules: [
          {
            test: /\.ts$/,
            use: [
              {
                loader: 'ts-loader',
                options: {
                  transpileOnly: true,
                },
              },
            ],
            exclude: /node_modules/,
          },
        ],
      },
      output: {
        path: path.resolve('.tmp'),
        filename: '[name].out.js',
        chunkFilename: '[id].[chunkHash].js',
      },
    },

    // test results reporter to use
    // possible values: 'dots', 'progress'
    // available reporters: https://npmjs.org/browse/keyword/karma-reporter
    reporters: ['progress'],
    client: isMochaOnly
      ? {
          mocha: {
            reporter: 'html',
            ui: 'bdd',
          },
        }
      : {},

    // web server port
    port: 9876,

    // enable / disable colors in the output (reporters and logs)
    colors: true,

    // level of logging
    // possible values: config.LOG_DISABLE || config.LOG_ERROR || config.LOG_WARN || config.LOG_INFO || config.LOG_DEBUG
    logLevel: config.LOG_INFO,

    // enable / disable watching file and executing tests whenever any file changes
    autoWatch: true,

    // start these browsers
    // available browser launchers: https://npmjs.org/browse/keyword/karma-launcher
    browsers: ['Chrome'],

    // Continuous Integration mode
    // if true, Karma captures browsers, runs the tests and exits
    singleRun: true,

    // Concurrency level
    // how many browser should be started simultaneous
    concurrency: Infinity,
  };

  config.set(configObj);
}
