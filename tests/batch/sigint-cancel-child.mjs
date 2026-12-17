// A real child that uses the headless cancellation handler, so a cancel request finalizes a
// transcript through the same path as SIGINT. Optional IPC reporting exercises the timeout report
// channel and its closed-channel behavior.
import { writeFileSync } from "node:fs";
import { cancelOnSigInt } from "../../src/lib/sigint.mjs";
import { sendWorkerTimeoutReport } from "../../src/lib/worker-timeout-report.mjs";

const ready = process.env.READY_FILE;
const transcript = process.env.TRANSCRIPT_FILE;
if (ready) writeFileSync(ready, "ready", "utf8");

if (process.env.IPC_REPORT === "1") {
  sendWorkerTimeoutReport({ count: 2, fallbackWorkerModel: "p/m2" });
  setTimeout(() => {
    if (typeof process.disconnect === "function" && process.connected) process.disconnect();
    setTimeout(() => {
      sendWorkerTimeoutReport({ count: 3, fallbackWorkerModel: null });
      if (process.env.IPC_AFTER_FILE) writeFileSync(process.env.IPC_AFTER_FILE, "sent", "utf8");
    }, 50);
  }, 20);
}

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
