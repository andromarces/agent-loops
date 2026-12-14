// CommonJS entry shim for a POSIX package root that holds a literal backslash.
// Node rejects an ESM entry URL whose path holds the encoded backslash.
// A resolve hook rewrites only that error.
// It accepts a bare package specifier, or a relative or absolute target whose real path is inside the package root.
const { realpathSync } = require("node:fs");
const { registerHooks } = require("node:module");
const { isAbsolute, relative, resolve, sep } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

// Node added module.registerHooks in v22.15.0 and v23.5.0, so every admitted release has it.
const PACKAGE_ROOT = resolve(__dirname, "../..");

function insideRoot(rootPath, path) {
  const rel = relative(rootPath, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function failedUrl(specifier, context, error) {
  if (specifier.startsWith("file:") || specifier.startsWith(".") || specifier.startsWith("/")) {
    return new URL(specifier, context.parentURL);
  }
  const match = /^Invalid module "([^"]+)" must not include encoded/.exec(error.message);
  if (!match) return null;
  return new URL(`file://${match[1].startsWith("/") ? "" : "/"}${match[1]}`);
}

function registerBackslashRootHook() {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (error?.code !== "ERR_INVALID_MODULE_SPECIFIER") throw error;
        let url;
        try {
          url = failedUrl(specifier, context, error);
        } catch {
          throw error;
        }
        if (!url || url.protocol !== "file:") throw error;
        let decoded;
        try {
          decoded = fileURLToPath(url);
        } catch {
          throw error;
        }
        let realTarget;
        try {
          realTarget = realpathSync(decoded);
        } catch {
          throw error;
        }
        // A bare package specifier follows Node's own lookup, including links outside the root.
        const bare = !(
          specifier.startsWith("file:") ||
          specifier.startsWith(".") ||
          specifier.startsWith("/")
        );
        if (bare) return { url: pathToFileURL(realTarget).href, shortCircuit: true };
        let realRoot;
        try {
          realRoot = realpathSync(PACKAGE_ROOT);
        } catch {
          throw error;
        }
        if (!insideRoot(realRoot, realTarget)) throw error;
        return { url: url.href, shortCircuit: true };
      }
    },
  });
}

// known-limit: a forwarding loader in NODE_OPTIONS resolves the entry before this function runs.
function runBootstrap(entryPath, { rewriteArgv = false } = {}) {
  const invoked = process.argv[1];
  if (typeof invoked === "string" && invoked.endsWith(".bootstrap.cjs")) {
    process.argv[1] = `${invoked.slice(0, -".bootstrap.cjs".length)}.mjs`;
  } else if (rewriteArgv) {
    process.argv[1] = entryPath;
  }
  registerBackslashRootHook();
  return import(pathToFileURL(entryPath).href);
}

module.exports = { runBootstrap };
