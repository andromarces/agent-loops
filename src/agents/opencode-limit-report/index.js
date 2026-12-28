// OpenCode plugin that the adapter adds to a model discovery run only (ADR 0414). It writes each
// model, with its effective limit, to the file that `options.out` names. It changes no model.
import { writeFileSync } from "node:fs";

export default {
  id: "agent-loop.model-limits",
  async setup(ctx) {
    await ctx.model.transform((editor) => {
      const models = editor
        .list()
        .map(({ providerID, id, enabled, limit }) => ({ providerID, id, enabled, limit }));
      writeFileSync(ctx.options.out, JSON.stringify(models));
    });
  },
};
