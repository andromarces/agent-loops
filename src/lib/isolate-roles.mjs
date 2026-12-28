// Parsing, stored-value validation, and the shared refusal of `--isolate-roles`.
// It reads the accepted CLIs from the adapter registry, so one list decides every parser.
import { isolateAgents } from "../agents/index.mjs";
import { normalizeAgent } from "./agent-kinds.mjs";

export const ISOLATE_ROLES = ["orchestrator", "worker", "reviewer"];

const roleList = (roles) => roles.join(", ");

function canonicalRoles(chosen) {
  return ISOLATE_ROLES.filter((role) => chosen.has(role));
}

/**
 * Parses a `--isolate-roles` value into a normalized role list: trimmed names, unique names, and the
 * fixed role order. An empty list, empty name, unknown role, or role outside `allowed` throws.
 * @param {string} value
 * @param {{ allowed?: string[], flag?: string, error?: (message: string) => Error }} [options]
 * @returns {string[]}
 */
export function parseIsolateRoles(
  value,
  {
    allowed = ISOLATE_ROLES,
    flag = "--isolate-roles",
    error = (message) => new Error(message),
  } = {},
) {
  const accepted = roleList(allowed);
  const names = String(value)
    .split(",")
    .map((name) => name.trim());
  if (value.trim() === "" || names.every((name) => name === "")) {
    throw error(`${flag} needs at least one role: ${accepted}.`);
  }
  const chosen = new Set();
  for (const name of names) {
    if (name === "") {
      throw error(`${flag} has an empty role name. Accepted roles: ${accepted}.`);
    }
    if (!ISOLATE_ROLES.includes(name)) {
      throw error(`${flag} has an unknown role: ${name}. Accepted roles: ${accepted}.`);
    }
    if (!allowed.includes(name)) {
      throw error(
        `${flag} does not accept ${name} for role dispatch: the interactive parent is not a child process. Accepted roles: ${accepted}.`,
      );
    }
    chosen.add(name);
  }
  return canonicalRoles(chosen);
}

/**
 * Validates a stored `isolateRoles` value. An absent or null value reads as none; any other value
 * must be a normalized list, or the refusal throws so malformed state is never ignored.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeStoredIsolateRoles(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`isolateRoles must be a list of role names, got: ${JSON.stringify(value)}.`);
  }
  const chosen = new Set();
  for (const item of value) {
    if (typeof item !== "string" || !ISOLATE_ROLES.includes(item) || chosen.has(item)) {
      throw new Error(
        `isolateRoles must be a normalized list of role names, got: ${JSON.stringify(value)}.`,
      );
    }
    chosen.add(item);
  }
  const canonical = canonicalRoles(chosen);
  if (canonical.length !== value.length || canonical.some((role, index) => role !== value[index])) {
    throw new Error(
      `isolateRoles must be a normalized list of role names, got: ${JSON.stringify(value)}.`,
    );
  }
  return [...canonical];
}

/**
 * Refuses one named role whose CLI has no verified isolation form. The refusal names the role label
 * and the CLI.
 * @param {string} role label, such as `worker` or `the fallback reviewer`
 * @param {string} cli
 * @returns {string | null}
 */
export function isolateCliRefusal(role, cli) {
  const kind = normalizeAgent(cli);
  if (isolateAgents.has(kind)) return null;
  const supported = [...isolateAgents].join(", ");
  return `--isolate-roles is not supported for ${role} with CLI ${cli}: no verified isolation form exists for ${kind}. Supported CLIs: ${supported}.`;
}

/**
 * Refuses a named role without a CLI, or with a CLI that has no verified isolation form.
 * @param {string[]} isolateRoles normalized role list
 * @param {Record<string, string | null>} roleKinds CLI of each role
 * @returns {string | null}
 */
export function isolateRolesRefusal(isolateRoles, roleKinds) {
  for (const role of isolateRoles) {
    const cli = roleKinds[role];
    if (cli === null || cli === undefined) {
      return `--isolate-roles requires --${role}: the flag restricts that role CLI.`;
    }
    const refusal = isolateCliRefusal(role, cli);
    if (refusal) return refusal;
  }
  return null;
}
