// Detects an ephemeral package root (npx, pnpm dlx, yarn dlx, bunx) that installed files must
// not name. The pnpm stable root lives in `stable-root.mjs`.
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { INHERITED_TMPDIR_ENV, readInheritedTmpdirs } from "../lib/inherited-tmpdir.mjs";

// `npx` installs the package under `<npm-cache>/_npx/<hash>/node_modules` and
// `pnpm dlx` under `<pnpm-home>/dlx/<hash>/<work>/node_modules`. `bunx` installs
// it under `<tmp>/bunx-<uid>-<package>/node_modules`, under
// `%LOCALAPPDATA%\bun-temp` on Windows, and under a `.bunx-<uid>` cache that is
// `<home>/.bun/install/cache` by default and `BUN_INSTALL_CACHE_DIR` when set.
// `yarn dlx` installs into a zip under `<tmp>/xfs-<id>/dlx-<pid>/.yarn/cache` that
// yarn deletes when the command ends. `<tmp>` is the system temporary directory,
// not a runner cache. The runner or the OS can delete each directory at any time.
// A global install, a project `node_modules`, and a linked clone all keep a
// stable package root.
// The match compares canonical paths, so a link, a `..` segment, or on Windows
// an 8.3 short segment in the package root or a temporary root does not change
// the result.
// On Linux (#707, Node v24.24.0): `npx` used `<home>/.npm/_npx`, `pnpm dlx` used
// `<home>/.cache/pnpm/dlx`, and `yarn dlx` used `/tmp/xfs-<id>/dlx-<pid>`.
// known-limit: a UNC spelling of a local drive, such as \\127.0.0.1\C$\..., stays distinct
// from C:\... because no realpath maps an administrative share to its drive. Such a package
// root is rare. Add a share-to-drive mapping if one is ever observed.
// Verified (2026-12-23, Windows 11 Pro Insider Preview 10.0.26320.10270, Node
// v27.0.0-alpha.0.4.0, commit e0aa8c20): a bunx layout whose temporary root and
// package root were both spelled through one native directory symlink was refused
// by `install --harness claude --dry-run`, as the canonical spelling was, and a
// stable parent was accepted. The run used `--preserve-symlinks` so the link
// spelling reached the check.
// Verified (2026-12-24, Windows 11 Pro Insider Preview 10.0.26320.10270, Node
// v27.0.0-alpha.0.4.0, yarn 4.9.2, bun 1.3.8, commit 1341d600): with TEMP and TMP set to the
// plain, the 8.3 short spelling, or a junction of one long temporary root, `yarn dlx` (PnP
// linker) placed its package at
// `<temp>/xfs-<hex>/dlx-<pid>/.yarn/cache/@andromarces-agent-loops-file-<hash>-<hash>.zip/node_modules/@andromarces/agent-loops`
// and `bunx` placed its package at
// `<temp>/bunx-<uid>-agent-loop@tarball@<hash>/node_modules/agent-loop`. `os.tmpdir()` was each
// set spelling, except that under the junction both package roots held the real long spelling
// while `os.tmpdir()` held the junction spelling. `install --harness claude --dry-run` exited 1
// with the refusal line in all six runs.
const EPHEMERAL_CACHE_DIRS = new Set(["_npx", "dlx"]);
// The bunx cache folder on Linux, with a numeric uid. It sits under any parent.
const BUNX_CACHE_DIR = /^\.bunx-\d+$/;
const BUNX_TEMP_DIR = /^bunx-\d+-[^@]+@[^@]+$/;
// A bunx package from a tarball, whose name holds a second @.
const BUNX_TARBALL_TEMP_DIR = /^bunx-\d+-[^@]+@tarball@[^@]+$/;
const BUNX_SCOPE_TEMP_DIR = /^bunx-\d+-@[^@]+$/;
const BUNX_SCOPED_VERSION_DIR = /^[^@]+@[^@]+$/;
const YARN_DLX_XFS_DIR = /^xfs-[0-9a-f]+$/;
const YARN_DLX_TEMP_DIR = /^dlx-\d+$/;
export const EPHEMERAL_ROOT_MESSAGE =
  "Refusing to install from an npx, pnpm dlx, yarn dlx, or bunx cache: the runner " +
  "or the system can delete it, and the entry points and guards written here would " +
  "then point at missing files. Install globally first (npm install -g " +
  "@andromarces/agent-loops or pnpm add -g @andromarces/agent-loops), then run " +
  "install again.";

const splitPath = (path) => path.split(/[\\/]+/).filter(Boolean);

/** The root of `path` and its segments below that root, for `pathApi`. */
function rootAndSegments(path, pathApi) {
  const { root } = pathApi.parse(path);
  return { root, segments: splitPath(path.slice(root.length)) };
}

// The path module and the realpath of a platform. On Windows the native realpath expands an 8.3
// short segment, which the JS realpath keeps.
const platformApi = (platform) =>
  platform === "win32"
    ? { path: win32, realpath: realpathSync.native }
    : { path: posix, realpath: realpathSync };

// A path for this platform is first resolved against the working directory. A path for another
// platform is only normalized.
function absolutePath(path, platform) {
  const { path: pathApi } = platformApi(platform);
  return platform === process.platform ? pathApi.resolve(path) : pathApi.normalize(path);
}

/**
 * Records `folder` as the first one that a check of the current `packageRootRefusal` call could
 * not read, so the refusal can name it, and returns `null`, the fail-closed result. `failures`
 * is that call's own record.
 */
function failAt(failures, folder) {
  failures.unreadable ??= folder;
  return null;
}

/**
 * The canonical spelling of `path`: the realpath of its deepest existing ancestor joined to the
 * rest, normalized, so a link such as macOS `/var` resolves to `/private/var` and a `..`
 * segment is resolved even when the path does not exist. A path for another platform
 * is only normalized. Returns `null` when a realpath fails for a reason other than a missing
 * path, such as EACCES or ELOOP, so the caller can fail closed.
 */
function canonicalPath(path, platform, failures) {
  const { path: pathApi, realpath } = platformApi(platform);
  const normalized = absolutePath(path, platform);
  if (platform !== process.platform) return normalized;
  for (let dir = normalized, tail = ""; ;) {
    try {
      return pathApi.join(realpath(dir), tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return failAt(failures, dir);
    }
    const parent = pathApi.dirname(dir);
    if (parent === dir) return normalized;
    tail = pathApi.join(pathApi.basename(dir), tail);
    dir = parent;
  }
}

// An 8.3 short name is at most 8 characters, a dot, and 3 more, with no space.
const SHORT_NAME_SHAPE = /^[^.\s]{1,8}(\.[^.\s]{1,3})?$/;

/**
 * `path` with each segment replaced by its long name, without resolving a link, so a junction
 * keeps its own spelling. Every segment is either positively resolved or the whole
 * expansion returns `null` so the caller fails closed. Positively resolved is a name that the
 * parent listing holds, or the listing entry with the same file id, so a hand-set alias with no
 * `~<digit>` resolves too. A failed stat or listing is unresolved, and so is a listing with no
 * matching entry while the segment still exists. A sibling entry whose stat fails is skipped, since
 * it can vanish or be unreadable between the listing and the stat, and a later entry can still match.
 *
 * A missing segment is also unresolved, because a short name can vanish by a rename. The first
 * missing segment is kept only when it cannot stand for a temporary root or a runner layout
 * directory, which is when its name has no 8.3 shape, or when `related` says that its existing
 * parent is neither at, above, nor below a temporary root. Every segment below a kept one is
 * missing too and is kept.
 *
 * Result (2026-12-23, Ubuntu 26.04.1 LTS on `ubuntu-latest`, runner image ubuntu-26.04 version
 * 20261214.36.1, Node v24.24.0, commit e0aa8c20): passed. A `--require` shim tagged each
 * `fs.realpathSync` read with its JavaScript caller stack and acted only on the first read tagged
 * `canonicalPath` at `package-root.mjs:88`. A rename of the temporary-root link refused 20 of 20
 * bunx and 5 of 5 yarn dlx runs; a delete of the layout directory reached through a link refused 20
 * of 20 and 5 of 5. Each repeat checked that the mutation had succeeded, and a non-zero exit counted
 * only with the guard's refusal text. The control acted before that same tagged read, and the
 * install refused too. A stable package root was accepted.
 * https://github.com/andromarces/agent-loops/actions/runs/51305674144
 *
 * UNC package root (2026-12-29, Windows Server 2025 build 26100, runner image win25-vs2026 version
 * 20261213.340.1, Node v26.15.1, product commit 861302b8, no agent CLI). The packaged
 * `install --harness claude --dry-run` refused each `\\127.0.0.1\C$\...` package root on `$`,
 * before this check. On a temporary SMB share with no `$` in its name, it accepted a stable root.
 * It refused bunx and yarn dlx layouts there with no change. It also refused them after a link
 * rename or a layout delete that followed the first canonicalization.
 *
 * A rename before the first look made a direct `isEphemeralPackageRoot` call accept, the known
 * limit in `packageRootRefusal`. A delete before that look left a dangling link, and the call
 * refused it.
 * https://github.com/andromarces/agent-loops/actions/runs/52584557176
 * https://github.com/andromarces/agent-loops/actions/runs/52602029650
 */
function expandShortSegments(path, related, failures) {
  const { root, segments } = rootAndSegments(path, win32);
  let expanded = root;
  for (const [i, segment] of segments.entries()) {
    const name = longName(expanded, segment, failures);
    if (name === null) return null;
    if (name === MISSING) {
      const canStandForRoot = SHORT_NAME_SHAPE.test(segment) && related(expanded);
      return canStandForRoot ? null : win32.join(expanded, ...segments.slice(i));
    }
    expanded = win32.join(expanded, name);
  }
  return expanded;
}

const MISSING = Symbol("missing");

/**
 * The long name of an existing segment, `MISSING` for a missing one, or `null` when unresolved. An
 * unreadable result records the segment when its first stat fails, and otherwise `parent`: a failed
 * listing, or a listing with no match, also when the second stat of the segment fails.
 */
function longName(parent, segment, failures) {
  let reading = join(parent, segment);
  try {
    const id = lstatSync(reading, { bigint: true }).ino;
    reading = parent;
    const names = readdirSync(parent);
    const lower = segment.toLowerCase();
    const named = names.find((name) => name.toLowerCase() === lower);
    if (named !== undefined) return named;
    for (const name of names) {
      try {
        if (lstatSync(join(parent, name), { bigint: true }).ino === id) return name;
      } catch {
        // A sibling that vanishes or cannot be read is skipped: a later entry can still match.
      }
    }
    // No entry matched. Re-read the segment: one that is gone now is missing, so a race that
    // removes it during the scan stays a missing segment, while one that remains is unresolved at
    // its parent, so an unreadable sibling still fails closed when nothing else matches.
    try {
      lstatSync(join(parent, segment), { bigint: true });
      return failAt(failures, parent);
    } catch (error) {
      return error?.code === "ENOENT" || error?.code === "ENOTDIR"
        ? MISSING
        : failAt(failures, parent);
    }
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR"
      ? MISSING
      : failAt(failures, reading);
  }
}

/** True when `path` exists as an entry that the realpath of a caller could not resolve. */
function isDanglingLink(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `path` with a leading part resolved through links: for each proper ancestor, the realpath of
 * that ancestor joined to the rest, so a link spelling of a parent folder, such as a junction to
 * a temporary root, meets the root's own spelling while a link below it keeps its own name.
 * A missing ancestor is skipped, except a link whose target is gone, since that link may
 * have named a temporary root. Returns `null` when a realpath fails for another reason,
 * so the caller can fail closed. With `bestEffort`, an ancestor that fails is dropped and the
 * others are kept.
 */
function resolvedParentSpellings(path, platform, failures, bestEffort = false) {
  const { path: pathApi, realpath } = platformApi(platform);
  const { root, segments } = rootAndSegments(path, pathApi);
  const found = [];
  for (let depth = 1; depth < segments.length; depth++) {
    try {
      found.push(
        pathApi.join(
          realpath(pathApi.join(root, ...segments.slice(0, depth))),
          ...segments.slice(depth),
        ),
      );
    } catch (error) {
      const ancestor = pathApi.join(root, ...segments.slice(0, depth));
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        if (bestEffort) continue;
        return failAt(failures, ancestor);
      }
      if (isDanglingLink(ancestor)) {
        if (bestEffort) continue;
        return failAt(failures, ancestor);
      }
    }
  }
  return found;
}

const startsWith = (list, prefix) => prefix.every((segment, i) => list[i] === segment);

/**
 * The spellings to match: the normalized path, which is what the installer renders into entry
 * points, and its canonical path. A package junction inside a runner layout matches by its own
 * spelling even when its target is stable, and on Windows each segment of that spelling expands
 * to its long name. A link spelling of a parent folder also matches by the resolved parent.
 * `null` when the canonical path, a parent, or an 8.3 expansion cannot be resolved.
 * `related` is passed to `expandShortSegments`.
 */
function spellings(path, platform, failures, related = () => false) {
  const canonical = canonicalPath(path, platform, failures);
  if (canonical === null) return null;
  const normalized = absolutePath(path, platform);
  const own =
    platform === "win32" && platform === process.platform
      ? expandShortSegments(normalized, related, failures)
      : normalized;
  if (own === null) return null;
  const parents =
    platform === process.platform ? resolvedParentSpellings(own, platform, failures) : [];
  return parents === null ? null : [...new Set([normalized, own, canonical, ...parents])];
}

/**
 * The temporary roots: yarn dlx uses `os.tmpdir()`, bunx also uses `/tmp`. A Codex turn replaces
 * `os.tmpdir()` with a private directory when the runtime creates one, so the temporary
 * directories that the turn inherited count too. On Windows, `%LOCALAPPDATA%\bun-temp` is an
 * optional bunx root only, which adds matches but no refusal. An unset, empty, or relative
 * `LOCALAPPDATA` adds no root. On Windows, Bun reads `TMPDIR`, then `TMP`, then `TEMP`
 * for its temporary directory (https://bun.com/docs/runtime/environment-variables). Each
 * absolute value is an optional bunx root.
 */
function temporaryRoots() {
  const { valid, paths } = readInheritedTmpdirs();
  const yarn = [tmpdir(), ...paths];
  const localAppData = process.platform === "win32" ? process.env.LOCALAPPDATA : undefined;
  const bunTemp =
    localAppData && win32.isAbsolute(localAppData) ? win32.join(localAppData, "bun-temp") : null;
  const bunWindowsTemps =
    process.platform === "win32"
      ? [process.env.TMPDIR, process.env.TMP, process.env.TEMP].filter(
          (value) => typeof value === "string" && win32.isAbsolute(value),
        )
      : [];
  // An invalid list hides the ancestors, so `invalid` makes the check refuse every root.
  return { yarn, bunx: [...yarn, "/tmp"], bunTemp, bunWindowsTemps, invalid: !valid };
}

/**
 * The prefixes of `packageRoot` that exist now, from the root down to the first missing one. This
 * is the first look at the path, taken before any canonicalization. Empty for another platform.
 */
function presentPrefixes(packageRoot, platform) {
  if (platform !== process.platform) return [];
  const { path: pathApi } = platformApi(platform);
  const absolute = absolutePath(packageRoot, platform);
  const { root, segments } = rootAndSegments(absolute, pathApi);
  const present = [];
  for (let depth = 1; depth <= segments.length; depth++) {
    const prefix = pathApi.join(root, ...segments.slice(0, depth));
    if (!existsSync(prefix)) break;
    present.push(prefix);
  }
  return present;
}

/**
 * True when the package root sits in an npx, pnpm dlx, or bunx cache: a
 * `.bunx-<uid>` directory with `node_modules` below it, or the cache directory, a
 * hash directory, then `node_modules`. On Windows the match folds case, because
 * an existing `_NPX`, `DLX`, or `.BUNX-<uid>` directory keeps its spelling.
 */
function isCacheRoot(packageRoot, platform) {
  const segments = splitPath(platform === "win32" ? packageRoot.toLowerCase() : packageRoot);
  const nodeModulesBelow = (index) => segments.slice(index + 1).includes("node_modules");
  for (let i = 0; i < segments.length; i++) {
    if (BUNX_CACHE_DIR.test(segments[i]) && nodeModulesBelow(i)) return true;
  }
  for (let i = 0; i < segments.length - 2; i++) {
    if (!EPHEMERAL_CACHE_DIRS.has(segments[i])) continue;
    if (!/^[0-9a-f]{16,}$/.test(segments[i + 1])) continue;
    if (nodeModulesBelow(i + 1)) return true;
  }
  return false;
}

/**
 * True when the package root sits in a bunx or yarn dlx layout directly under a
 * temporary root. The layout is `bunx-<uid>-<name>@<version>`, the tarball form
 * `bunx-<uid>-<name>@tarball@<hash>` (or `bunx-<uid>-@<scope>` then
 * `<name>@<version>`) then `node_modules`, or `xfs-<hex>` then `dlx-<pid>` with
 * `node_modules` below. The same layout under a stable parent does not match.
 */
function isTempRunnerRoot(packageRoot, platform, tempRoots) {
  const fold = platform === "win32" ? (text) => text.toLowerCase() : (text) => text;
  const segments = splitPath(fold(packageRoot));
  const keys = (roots) => roots.map((root) => splitPath(fold(root)).join("/"));
  const bunxRoots = keys(tempRoots.bunx);
  const yarnRoots = keys(tempRoots.yarn);
  const under = (roots, i) => roots.includes(segments.slice(0, i).join("/"));
  return segments.some((segment, i) => {
    const next = segments[i + 1] ?? "";
    if (BUNX_TEMP_DIR.test(segment) || BUNX_TARBALL_TEMP_DIR.test(segment)) {
      return under(bunxRoots, i) && next === "node_modules";
    }
    if (BUNX_SCOPE_TEMP_DIR.test(segment)) {
      return (
        under(bunxRoots, i) &&
        BUNX_SCOPED_VERSION_DIR.test(next) &&
        segments[i + 2] === "node_modules"
      );
    }
    if (YARN_DLX_XFS_DIR.test(segment)) {
      return (
        under(yarnRoots, i) &&
        YARN_DLX_TEMP_DIR.test(next) &&
        segments.slice(i + 2).includes("node_modules")
      );
    }
    return false;
  });
}

/**
 * The spellings of an optional root, which only add matches. Each spelling resolves on its own:
 * the normalized path, the canonical path, the 8.3 expansion, and each resolved parent spelling
 * is kept when it resolves and dropped when it fails. So a failure in one step never hides
 * another spelling, and such a root never refuses a package root and never names a folder in
 * another refusal.
 */
function optionalRootSpellings(root, platform) {
  const failures = { unreadable: null };
  const normalized = absolutePath(root, platform);
  const canonical = canonicalPath(root, platform, failures);
  const own =
    platform === "win32" && platform === process.platform
      ? expandShortSegments(normalized, () => false, failures)
      : normalized;
  const parents =
    platform === process.platform
      ? resolvedParentSpellings(own ?? normalized, platform, failures, true)
      : [];
  return [...new Set([normalized, own, canonical, ...parents].filter(Boolean))];
}

/**
 * True when the package root resolves inside an npx, pnpm dlx, yarn dlx, or bunx
 * temporary layout. On Windows every match compares case-insensitively. A path that cannot be
 * canonicalized (a realpath error other than a missing path) is refused.
 * @param {string} packageRoot
 * @param {NodeJS.Platform} [platform]
 * @param {{ bunx: string[], yarn: string[], bunTemp?: string | null, bunWindowsTemps?: string[], invalid?: boolean }} [tempRoots] Temporary roots to compare against, for tests. `bunTemp` and `bunWindowsTemps` only add bunx matches. `invalid` refuses every root.
 */
export function isEphemeralPackageRoot(
  packageRoot,
  platform = process.platform,
  tempRoots = temporaryRoots(),
) {
  return packageRootRefusal(packageRoot, platform, tempRoots) !== null;
}

const EPHEMERAL = { kind: "ephemeral" };

/**
 * `{ kind: "unreadable", folder }` when a check fails closed on a folder it cannot read, `EPHEMERAL`
 * for any other refusal, else `null`. `folder` is the first folder that a check cannot read.
 */
function packageRootRefusal(packageRoot, platform, tempRoots) {
  const failures = { unreadable: null };
  if (tempRoots.invalid === true) return EPHEMERAL;
  // `isEphemeralPackageRoot` also looks at each prefix of the package root once, before the first
  // canonicalization. It refuses when a prefix that this look saw is missing at the second check.
  const seen = presentPrefixes(packageRoot, platform);
  // `isEphemeralPackageRoot` takes the canonical path of the package root first, before it reads the
  // temporary roots. It accepts the path only when that canonical path is among the spellings of the
  // first check. A second check must give the same spellings. A rename or delete that lands after
  // that first canonicalization has read the affected segment refuses the install.
  const initial = canonicalPath(packageRoot, platform, failures);
  // The optional roots only add matches. Their own failures are dropped, so they cannot refuse a
  // package root or name a folder in another refusal.
  const bunTemp = tempRoots.bunTemp ? optionalRootSpellings(tempRoots.bunTemp, platform) : [];
  const bunWindowsTemps = (tempRoots.bunWindowsTemps ?? []).flatMap((root) =>
    optionalRootSpellings(root, platform),
  );
  // A path that cannot be resolved is a runner cache only when a spelling of it shows the layout,
  // under a temporary root as given or as its realpath resolves it.
  const unresolved = () => {
    const absolute = absolutePath(packageRoot, platform);
    const resolve = (roots) => [
      ...roots,
      ...roots.map((root) => canonicalPath(root, platform, failures)),
    ];
    const roots = {
      bunx: [...resolve(tempRoots.bunx), ...bunTemp, ...bunWindowsTemps],
      yarn: resolve(tempRoots.yarn),
    };
    roots.bunx = roots.bunx.filter(Boolean);
    roots.yarn = roots.yarn.filter(Boolean);
    const candidates = [
      absolute,
      initial,
      ...(resolvedParentSpellings(absolute, platform, failures) ?? []),
    ];
    return candidates.some(
      (spelling) =>
        spelling !== null &&
        (isCacheRoot(spelling, platform) || isTempRunnerRoot(spelling, platform, roots)),
    )
      ? EPHEMERAL
      : { kind: "unreadable", folder: failures.unreadable };
  };
  // bunx roots are the yarn roots plus extras (`/tmp`), so each yarn root is resolved once.
  const spellingsOf = new Map();
  const spellingsOfRoot = (root) => {
    if (!spellingsOf.has(root)) spellingsOf.set(root, spellings(root, platform, failures));
    return spellingsOf.get(root);
  };
  const bunx = tempRoots.bunx.map(spellingsOfRoot);
  const yarn = tempRoots.yarn.map(spellingsOfRoot);
  if (bunx.includes(null) || yarn.includes(null)) return unresolved();
  // The optional root stays out of the 8.3 guard's root list, so a missing short segment in a
  // stable path is not refused because bun-temp is present.
  const rootSegments = [...bunx.flat(), ...yarn.flat()].map((root) =>
    splitPath(root.toLowerCase()),
  );
  const matchedBunx = [...bunx.flat(), ...bunTemp, ...bunWindowsTemps];
  const related = (dir) => {
    const segments = splitPath(dir.toLowerCase());
    return rootSegments.some((root) => startsWith(root, segments) || startsWith(segments, root));
  };
  const matches = (list) =>
    list.some(
      (spelling) =>
        isCacheRoot(spelling, platform) ||
        isTempRunnerRoot(spelling, platform, { bunx: matchedBunx, yarn: yarn.flat() }),
    );
  const packageSpellings = spellings(packageRoot, platform, failures, related);
  // A path that cannot be canonicalized cannot be ruled out, so the check refuses it.
  if (packageSpellings === null) return unresolved();
  if (matches(packageSpellings)) return EPHEMERAL;
  // The path is accepted only when a second check sees the same spellings, and when the canonical
  // path taken before the temporary roots were read is among them, so a path that changes while
  // the check runs is refused. So is a prefix that the first look saw and that is gone now.
  const again = spellings(packageRoot, platform, failures, related);
  if (seen.some((prefix) => !existsSync(prefix))) return EPHEMERAL;
  if (initial === null || again === null) return unresolved();
  const changed =
    !packageSpellings.includes(initial) ||
    again.length !== packageSpellings.length ||
    again.some((spelling, i) => spelling !== packageSpellings[i]);
  // known-limit: a change that lands before that first look reads the affected segment, or while it
  // reads it, is accepted. The process then never sees the segment present, so a
  // vanished link spelling of a temporary root looks the same as a missing stable path. The
  // missing-segment rule above keeps that path accepted on purpose. No check inside one process can
  // tell the two apart without refusing every missing stable path and missing default root. A change
  // after the second check is not detected either, for example a runner that deletes its folder
  // while the installer writes files. That deletion is the one that the refusal exists for.
  return changed ? EPHEMERAL : null;
}

export const INHERITED_TMPDIR_INVALID_MESSAGE =
  `Refusing to install: ${INHERITED_TMPDIR_ENV} is set but is not a JSON array of absolute ` +
  "paths, so the installer cannot tell whether this package root is a temporary one. " +
  "Unset it, then run install again.";

// A double quote ends the shell double-quoted command and the plugin string literal, a dollar
// sign or a backtick starts shell expansion, a percent sign expands in cmd.exe even inside
// double quotes, and a control character breaks the line.
const UNENCODABLE_CHAR = /["$`%]/;
const CONTROL_CHAR = /\p{Cc}/u;

function hasUnencodableCharacter(packageRoot) {
  return UNENCODABLE_CHAR.test(packageRoot) || CONTROL_CHAR.test(packageRoot);
}

const unencodableRootMessage = (packageRoot) =>
  `Refusing to install: the package root ${packageRoot} holds a character that the generated ` +
  "commands and the OpenCode plugin cannot encode. Move the package to a path without a double " +
  "quote, dollar sign, backtick, percent sign, or control character, then run install again.";

/**
 * The reason that `install` refuses `packageRoot`, or null. An invalid
 * `AGENT_LOOP_INHERITED_TMPDIR` refuses every root. A folder that the check cannot read refuses
 * with its own message, since the root is then not known to be a runner cache. A root
 * that holds a character the generated files cannot encode is refused before any write.
 */
export function installRefusal(packageRoot) {
  if (hasUnencodableCharacter(packageRoot)) return unencodableRootMessage(packageRoot);
  const tempRoots = temporaryRoots();
  if (tempRoots.invalid) return INHERITED_TMPDIR_INVALID_MESSAGE;
  const refusal = packageRootRefusal(packageRoot, process.platform, tempRoots);
  if (refusal?.kind === "unreadable") return unreadableRootMessage(packageRoot, refusal.folder);
  return refusal === EPHEMERAL ? EPHEMERAL_ROOT_MESSAGE : null;
}

const unreadableRootMessage = (packageRoot, folder) =>
  `Refusing to install: the folder ${folder ?? packageRoot} cannot be read or resolved, so the ` +
  `installer cannot tell whether the package path ${packageRoot} is a temporary root. ` +
  "Fix the folder permissions, then run install again.";
