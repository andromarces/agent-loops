// A real child that uses the headless cancellation handler, so a cancel request finalizes a
// transcript through the same path as SIGINT.
import { writeFileSync } from "node:fs";
import { cancelOnSigInt } from "../../src/lib/sigint.mjs";

const ready = process.env.READY_FILE;
const transcript = process.env.TRANSCRIPT_FILE;
if (ready) writeFileSync(ready, "ready", "utf8");

const controller = new AbortController();
controller.signal.addEventListener(
  "abort",
  () => {
    if (transcript) {
      writeFileSync(
        transcript,
        JSON.stringify({ events: [{ type: "cancel" }], exitCode: 130 }),
        "utf8",
      );
    }
    process.exit(130);
  },
  { once: true },
);
cancelOnSigInt(controller);
setInterval(() => {}, 1000);
