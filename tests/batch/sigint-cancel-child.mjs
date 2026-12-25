// A real child that uses the headless cancellation handler, so a cancel request finalizes a
// transcript through the same path as SIGINT. Optional IPC reporting exercises the timeout report
// channel, its exit without a channel listener, and behavior after the parent disconnects.
import { writeFileSync } from "node:fs";
import { cancelOnSigInt } from "../../src/lib/sigint.mjs";
import { sendWorkerTimeoutReport } from "../../src/lib/worker-timeout-report.mjs";

const ready = process.env.READY_FILE;
const transcript = process.env.TRANSCRIPT_FILE;

if (process.env.IPC_EXIT === "1") {
  if (ready) writeFileSync(ready, "ready", "utf8");
  sendWorkerTimeoutReport({ count: 2, fallbackWorkerModel: "p/m2" });
} else {
  if (process.env.IPC_REPORT === "1") {
    sendWorkerTimeoutReport({ count: 2, fallbackWorkerModel: "p/m2" });
    process.on("disconnect", () => {
      sendWorkerTimeoutReport({ count: 3, fallbackWorkerModel: null });
      if (process.env.IPC_AFTER_FILE) writeFileSync(process.env.IPC_AFTER_FILE, "sent", "utf8");
    });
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
  // The ready file means that the SIGINT handler is registered.
  if (ready) writeFileSync(ready, "ready", "utf8");
  setInterval(() => {}, 1000);
}
