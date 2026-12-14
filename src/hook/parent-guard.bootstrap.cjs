const { join } = require("node:path");
const { runBootstrap } = require("../lib/bootstrap.cjs");

module.exports = runBootstrap(join(__dirname, "parent-guard.mjs"));
