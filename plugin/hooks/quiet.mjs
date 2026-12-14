// Claude starts the selected runtime directly on Windows. Keep stdin and successful hook output,
// but a missing or moved entry must not interrupt the session or print a private path.
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

const entry = process.argv[2];
if (entry && isAbsolute(entry)) {
  spawnSync(process.execPath, [entry], { stdio: ["inherit", "inherit", "ignore"], windowsHide: true });
}
