// Child process for logOutputOrdering.test.mjs: the service's real logger (config/logger.js) writing lines
// while the process also writes large blocks to process.stdout, as a node:test child writes its protocol
// frames. The parent reads slowly (a busy test runner), so the pipe fills and stdout writes become partial.
// A block must reach the parent whole: nothing may be written inside it.
const { default: logger, flushLogs } = await import("../../config/logger.js");
const BLOCKS = Number(process.env.BLOCKS) || 60;
for (let i = 0; i < BLOCKS; i++) {
  process.stdout.write(`<B${String(i).padStart(4, "0")}${"A".repeat(200000)}>\n`);
  for (let j = 0; j < 25; j++) logger.info({ i, j }, `line ${i}-${j}`);
  await new Promise((r) => setTimeout(r, 2));
}
await flushLogs({ timeoutMs: Number(process.env.FLUSH_MS) || 1000 });
process.exit(0);
