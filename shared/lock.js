'use strict';

/**
 * A tiny in-process mutex. Text files have no transactions, so every
 * read-modify-write of a "table" goes through one of these.
 */
function createLock() {
  let tail = Promise.resolve();
  return function withLock(fn) {
    const run = tail.then(() => fn());
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { createLock };
