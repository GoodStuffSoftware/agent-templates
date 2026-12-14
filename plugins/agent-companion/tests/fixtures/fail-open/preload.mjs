// Test preload (node --import): makes fs.openSync throw EIO for any path that ends with the value of
// AC_TEST_FAIL_OPEN_SUFFIX, so a child process meets a file it really cannot read. Used by checks-unread-files.test.mjs.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const suffix = process.env.AC_TEST_FAIL_OPEN_SUFFIX;
if (suffix) {
  const real = fs.openSync;
  fs.openSync = function openSync(p, ...rest) {
    if (typeof p === 'string' && p.replace(/\\/g, '/').endsWith(suffix)) {
      throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    }
    return real.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
}
