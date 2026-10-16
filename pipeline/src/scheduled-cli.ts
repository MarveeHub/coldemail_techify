import { executeScheduledPipeline } from "./scheduled-command";

void executeScheduledPipeline(process.env)
  .then((exitCode) => { process.exitCode = exitCode; });
