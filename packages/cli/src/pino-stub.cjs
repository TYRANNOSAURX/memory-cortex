"use strict";

const noop = () => undefined;
const logger = {
  child() {
    return logger;
  },
  debug: noop,
  error: noop,
  fatal: noop,
  info: noop,
  level: "silent",
  trace: noop,
  warn: noop,
};

module.exports = () => logger;
