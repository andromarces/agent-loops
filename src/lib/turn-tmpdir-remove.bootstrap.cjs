const { join } = require("node:path");
const { runBootstrap } = require("./bootstrap.cjs");

module.exports = runBootstrap(join(__dirname, "turn-tmpdir-remove.mjs"));
