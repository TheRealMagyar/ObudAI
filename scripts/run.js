import { spawn } from "node:child_process";

const watch = process.argv.includes("--watch");
const children = ["api/server.js", "bot/index.js"].map((script) =>
  spawn(process.execPath, watch ? ["--watch", script] : [script], { stdio: "inherit" }),
);

function shutdown() {
  for (const child of children) child.kill();
}

process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
