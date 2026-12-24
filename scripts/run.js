import { spawn } from "node:child_process";

const watch = process.argv.includes("--watch");
let stopping = false;

const children = ["api/server.js", "bot/index.js"].map((script) => {
  const child = spawn(process.execPath, watch ? ["--watch", script] : [script], { stdio: "inherit" });
  child.on("exit", (code) => {
    if (stopping) return;
    console.error(`${script} leállt (${code ?? "jelzés"}). A másik folyamatot is leállítom.`);
    shutdown(code || 1);
  });
  return child;
});

function shutdown(code) {
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
