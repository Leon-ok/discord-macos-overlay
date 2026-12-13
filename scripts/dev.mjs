#!/usr/bin/env node
// Development helper: evaluates code inside the running Discord (requires development mode:
// `scripts/dev-mode.sh on`, or `scripts/install-mod.sh --dev`).
//
//   node scripts/dev.mjs main   "<js>"   run in Discord's main process (main.js scope: pip, state, log, ...)
//   node scripts/dev.mjs window "<js>"   run in Discord's main window, where pip.js runs (window.__macPip)
//   node scripts/dev.mjs pip    "<js>"   run in the floating call window
//   node scripts/dev.mjs reload          re-inject pip.js / pip.css after editing them
//
// Without code on the command line, the code is read from stdin.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [target, ...rest] = process.argv.slice(2);
if (!target) {
  console.error("usage: dev.mjs <main|window|pip|reload> [code]");
  process.exit(2);
}

const info = JSON.parse(readFileSync(join(homedir(), "Library/Application Support/DiscordMacOverlay/dev-server.json"), "utf8"));
let code = rest.join(" ") || (target === "reload" ? "" : readFileSync(0, "utf8"));
// In a page, executeJavaScript hides the error behind "Script failed to execute", so catch it there.
if (target !== "main" && target !== "reload") code = `try {\n${code}\n} catch (e) { ({ __error: String((e && e.stack) || e) }) }`;
const body = target === "reload" ? { target: "main", code: "reload()" } : { target, code };

const response = await fetch(`http://127.0.0.1:${info.port}/`, {
  method: "POST",
  headers: { "x-token": info.token, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const result = await response.json();
if (result.ok && result.result && typeof result.result === "object" && "__error" in result.result) {
  result.ok = false;
  result.error = result.result.__error;
}
if (!result.ok) {
  console.error(result.error);
  process.exit(1);
}
console.log(typeof result.result === "string" ? result.result : JSON.stringify(result.result, null, 2));
