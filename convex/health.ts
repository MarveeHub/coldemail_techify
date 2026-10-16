import { internalQuery } from "./_generated/server";

export const check = internalQuery({
  args: {},
  handler: async (ctx) => {
    await Promise.all([
      ctx.db.query("campaigns").take(1),
      ctx.db.query("pipelineRuns").take(1),
      ctx.db.query("campaignStats").take(1),
      ctx.db.query("providerRuns").take(1),
      ctx.db.query("leads").take(1),
      ctx.db.query("funnelEvents").take(1),
    ]);
    return { ok: true, schemaVersion: 6, statsVersion: 1 };
  },
});
