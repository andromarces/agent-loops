import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { programOnPath } from "./src/lib/program-lookup.mjs";

// Git supplies tracked files and untracked files that no exclude source ignores.
// A failed Git call throws, so the lint fails instead of linting zero files.
// This file runs inside markdownlint-cli2, so it changes no environment variable.
const gitFiles = execFileSync(
  programOnPath("git"),
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
).split("\0");
const markdownFiles = gitFiles.filter(
  (file) => file.endsWith(".md") && statSync(file, { throwIfNoEntry: false })?.isFile(),
);
if (markdownFiles.length === 0) {
  throw new Error("No Markdown files found by git ls-files.");
}

export default {
  noProgress: true,
  // Literal paths pass Git's file list to markdownlint-cli2 without glob matching.
  globs: markdownFiles.map((file) => `:${file}`),
  config: {
    // Prose lines have no length limit. Oxfmt keeps the author's line breaks.
    MD013: false,
    // Oxfmt numbers each list, and a list can continue the numbers of an earlier section.
    MD029: false,
    // A code span can quote a literal separator, such as `, `.
    MD038: false,
    // A code block can hold verbatim tool output.
    MD010: { code_blocks: false },
  },
  overrides: [
    {
      // Installed templates are fragments with no title.
      filter: ["src/install/templates/**"],
      combine: "merge",
      config: { MD041: false },
    },
  ],
};
