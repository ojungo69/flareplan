import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { VERSION } from "../../src/core/output.ts";

const detached = new URL("../../plugin/", import.meta.url);
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const tarRoot = "node-v1.2.3-darwin-arm64";
const server = "flareplan-1.2.3.mjs";
let home: string, launch: string, cache: string, archive: string, app: string;

// Only the transport and target platform are fakes. Exercise the shipped shell, tar, checksums and cache.
const fixture = [
  'uname() { case "$1" in -s) echo Darwin ;; -m) echo "${ARCH:-arm64}" ;; esac; }',
  'curl() {',
  '  printf "fetch\\n" >> "$HOME/requests"',
  '  [ -z "$OFFLINE" ] || return 1',
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      --continue-at) shift; resume=$1 ;;',
  '      --output) shift; target=$1 ;;',
  '      https://github.com/ojungo69/flareplan/releases/download/v1.2.3/flareplan-1.2.3.mjs)',
  '        [ -z "${NO_GITHUB:-}" ] || return 1',
  '        cp "$HOME/server" "$target"',
  '        if [ "${NETWORK:-}" = delayed ]; then ln "$target" "$HOME/server-writer"; fi ;;',
  '      https://nodejs.org/dist/v1.2.3/node-v1.2.3-darwin-arm64.tar.gz)',
  '        case "${NETWORK:-}" in',
  '          timeout) head -c 30 "$HOME/archive" > "$target"; return 28 ;;',
  '          delayed) head -c 30 "$HOME/archive" > "$target"; ln "$target" "$HOME/writer"; return 28 ;;',
  '          resume) [ "${resume:-}" = - ] && [ "$(wc -c < "$target")" -eq 30 ] || return 33;',
  '                  if [ -f "$HOME/writer" ]; then printf late >> "$HOME/writer"; fi;',
  '                  tail -c +31 "$HOME/archive" >> "$target" ;;',
  '          no_range) return 33 ;;',
  '          *) cp "$HOME/archive" "$target" ;;',
  '        esac ;;',
  '      *://*) return 1 ;;',
  '    esac',
  '    shift',
  '  done',
  '  [ -z "$INTERRUPT" ] || return 1',
  '}',
  '. "$0"',
].join("\n");
const env = (extra = {}) => ({
  HOME: home, PATH: "/usr/bin:/bin", OFFLINE: "", INTERRUPT: "", NODE_OPTIONS: "must-not-pass-through", ...extra,
});
const run = (extra = {}, ...args: string[]) => spawnSync("/bin/sh", ["-c", fixture, launch, ...args], {
  encoding: "utf8", cwd: join(home, "project"), env: env(extra),
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fp plugin $test "));
  const dir = join(home, "plug in & copy");
  launch = join(dir, "scripts/start-mcp");
  cache = join(home, ".cache/flareplan");
  archive = join(home, "archive");
  app = join(home, "server");
  mkdirSync(join(home, "project"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(new URL("scripts/start-mcp", detached), launch);
  writeFileSync(app, "verified");
  const bin = join(home, tarRoot, "bin/node");
  mkdirSync(join(home, tarRoot, "bin"), { recursive: true });
  writeFileSync(bin, '#!/bin/sh\n[ "$#" = 1 ] && [ -z "$NODE_OPTIONS" ] || exit 2\ncat "$1"\n');
  execFileSync("tar", ["czf", archive, tarRoot + "/bin/node"], { cwd: home });
  writeFileSync(join(dir, "release.txt"), [
    "server 1.2.3 " + hash(app), "node 1.2.3", "darwin-arm64 " + hash(archive) + " " + hash(bin), "",
  ].join("\n"));
});
afterEach(() => rmSync(home, { force: true, recursive: true }));

it("requests both missing files in one transfer batch on first connection", () => {
  expect(run()).toMatchObject({ status: 0, stdout: "verified" });
  expect(readFileSync(join(home, "requests"), "utf8")).toBe("fetch\n");
});

it("uses an interrupted runtime download on the next connection and only executes verified bytes", () => {
  expect(run({ NETWORK: "timeout" })).toMatchObject({ status: 1, stdout: "" });
  expect(existsSync(join(cache, tarRoot))).toBe(false);
  expect(run({ NETWORK: "resume" })).toMatchObject({ status: 0, stdout: "verified" });
  expect(readdirSync(cache).sort()).toEqual([server, tarRoot]);
});

it("keeps the retry independent when a timed-out client is still writing to its old file", () => {
  expect(run({ NETWORK: "delayed" }).status).toBe(1);
  writeFileSync(join(home, "server-writer"), "late");
  expect(readFileSync(join(cache, server), "utf8")).toBe("verified");
  expect(run({ NETWORK: "resume", NO_GITHUB: "1" })).toMatchObject({ status: 0, stdout: "verified" });
  expect(statSync(join(home, "writer")).size).toBe(34);
});

it("keeps only verified server bytes when a parallel runtime transfer times out", () => {
  writeFileSync(app, "incomplete");
  expect(run({ NETWORK: "timeout" })).toMatchObject({ status: 1, stdout: "" });
  expect(existsSync(join(cache, server))).toBe(false);
  writeFileSync(app, "verified");
  expect(run({ NETWORK: "resume" })).toMatchObject({ status: 0, stdout: "verified" });
});

it("discards an unusable range so a later connection can start cleanly", () => {
  expect(run({ NETWORK: "timeout" }).status).toBe(1);
  expect(run({ NETWORK: "no_range" }).status).toBe(1);
  expect(readdirSync(cache).every(name => name === server)).toBe(true);
  expect(run()).toMatchObject({ status: 0, stdout: "verified" });
});

it("rejects an archive with a different executable even if its archive checksum agrees", () => {
  const pins = join(home, "plug in & copy/release.txt");
  const wrong = hash(app);
  const correct = hash(join(home, tarRoot, "bin/node"));
  writeFileSync(pins, readFileSync(pins, "utf8").replace(correct, wrong));
  expect(run()).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("checksum") });
  expect(existsSync(join(cache, tarRoot))).toBe(false);
});

it("will not follow a linked file even when the bytes at its target have the right hash", () => {
  mkdirSync(cache, { recursive: true });
  symlinkSync(app, join(cache, server));
  expect(run().status).not.toBe(0);
  expect(existsSync(join(home, "requests"))).toBe(false);
  expect(readFileSync(app, "utf8")).toBe("verified");
});

it("starts concurrent clients without a global runtime, then uses the same private files offline", async () => {
  const start = () => promisify(execFile)("/bin/sh", ["-c", fixture, launch], { cwd: join(home, "project"), env: env() });
  const clients = await Promise.all([start(), start()]);
  for (const result of clients) expect(result).toEqual({ stdout: "verified", stderr: "" });
  expect(statSync(cache).mode & 0o077).toBe(0);
  expect(readdirSync(cache).sort()).toEqual([server, tarRoot]);
  const requests = readFileSync(join(home, "requests"), "utf8");
  expect(run({ OFFLINE: "1" })).toMatchObject({ status: 0, stdout: "verified", stderr: "" });
  expect(readFileSync(join(home, "requests"), "utf8")).toBe(requests);
  expect(readdirSync(join(home, "project"))).toEqual([]);
});

it.each(["archive", "app", "interrupted"])("never executes a first download that failed verification (%s), and can retry", problem => {
  const file = problem === "archive" ? archive : app;
  const saved = readFileSync(file);
  if (problem !== "interrupted") writeFileSync(file, "unexpected data");
  const failed = run({ INTERRUPT: problem === "interrupted" ? "1" : "" });
  expect(failed.status).not.toBe(0);
  expect(failed.stdout).toBe("");
  expect(failed.stderr).toContain("FlarePlan");
  expect(failed.stderr).not.toContain(home);
  expect(readdirSync(cache).every(name => [server, tarRoot].includes(name))).toBe(true);
  writeFileSync(file, saved);
  expect(run()).toMatchObject({ status: 0, stdout: "verified" });
});

it.each([server, tarRoot])("checks cached %s again before launch and repairs it from a verified copy", name => {
  expect(run().status).toBe(0);
  const file = join(cache, name);
  chmodSync(file, 0o700);
  writeFileSync(file, "#!/bin/sh\necho changed\n");
  const failed = run({ OFFLINE: "1" });
  expect(failed.status).not.toBe(0);
  expect(failed.stdout).toBe("");
  expect(run()).toMatchObject({ status: 0, stdout: "verified" });
});

it("refuses extra arguments, unsupported platforms and redirected caches before making requests", () => {
  expect(run({}, "--repo", home).status).not.toBe(0);
  expect(run({ ARCH: "other" }).status).not.toBe(0);
  symlinkSync(join(home, "project"), join(home, ".cache"));
  expect(run().status).not.toBe(0);
  expect(readdirSync(join(home, "project"))).toEqual([]);
  expect(existsSync(join(home, "requests"))).toBe(false);
});

it("ships one versioned server and archive and executable digests for each supported platform", () => {
  const rows = readFileSync(new URL("release.txt", detached), "utf8").trim().split("\n").map(row => row.split(" "));
  const digest = expect.stringMatching(/^[0-9a-f]{64}$/);
  expect(rows).toEqual([
    ["server", VERSION, digest], ["node", expect.stringMatching(/^\d+\.\d+\.\d+$/)],
    ...["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map(os => [os, digest, digest]),
  ]);
});
