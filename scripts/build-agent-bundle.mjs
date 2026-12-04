#!/usr/bin/env node
/**
 * Assemble the release sidecar: a relocatable CPython, the agent's dependencies,
 * the agent source, and the wake models, all under
 * `sayuri-ui/src-tauri/resources/` so Tauri can copy them into the installer.
 *
 * ## Why a bundled interpreter instead of PyInstaller
 *
 * The worker is a long-lived LiveKit `AgentServer` that imports plugins by name
 * and starts Playwright from Python. A one-file executable has to be told about
 * every one of those imports, and the failure mode is an import that only breaks
 * on the user's machine. A complete, relocatable CPython tree keeps the agent
 * running as the code that was tested, and `python_env.rs` points at it.
 *
 * ## What is deliberately not bundled
 *
 * - `agent/.env` -- it holds the developer's real keys. The released app reads
 *   the OS keyring and the saved configuration document instead.
 * - `agent/tests/` -- test code is not shipped, and it imports fixtures.
 * - The wake *bench* assets (`wake/piper*`, `wake/clips`, `wake/asr`) -- they are
 *   measurement material, ~180 MB. The detector needs `wake/sherpa-kws` plus the
 *   keyword list; the transcription worker needs `wake/asr-offline`.
 *
 * Usage:
 *   node scripts/build-agent-bundle.mjs [--no-browser]
 *
 * `--no-browser` skips Playwright's Chromium, which makes the installer much
 * smaller but leaves the `browse` tool reporting that its browser is missing
 * (the tool already says so instead of failing to start).
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agentSource = path.join(root, "agent");
const stage = path.join(root, "sayuri-ui", "src-tauri", "resources");
const cache = path.join(root, ".cache", "agent-bundle");

// Pinned so a release is reproducible. `install_only_stripped` is the same
// interpreter without debug symbols, which is about 30 MB smaller.
const RUNTIME_URL =
  process.env.SAYURI_PYTHON_RUNTIME_URL ??
  "https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-x86_64-pc-windows-msvc-install_only_stripped.tar.gz";

const withBrowser = !process.argv.includes("--no-browser");

/**
 * Directories and files that must not ship.
 *
 * Paths are matched against the slash-separated agent-relative path, so
 * `wake/piper-voices` is skipped without also skipping `wake/sherpa-kws`.
 */
const SKIP_PREFIXES = [
  "__pycache__/",
  ".venv/",
  "tests/",
  ".pytest_cache/",
  "wake/piper/",
  "wake/piper-voices/",
  "wake/clips/",
  "wake/asr/",
];

const SKIP_FILES = new Set([
  ".env",
  "lumine_audit.jsonl",
  "sayuri_audit.jsonl",
  "lumine.config.json",
  "sayuri.config.json",
]);

function log(message) {
  console.log(`[bundle] ${message}`);
}

function fail(message) {
  console.error(`[bundle] ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    fail(`${command} could not run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${command} exited with ${result.status}`);
  }
}

async function download(url, destination) {
  if (existsSync(destination) && (await fs.stat(destination)).size > 1_000_000) {
    log(`using cached ${path.basename(destination)}`);
    return;
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  log(`downloading ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    fail(`download failed with HTTP ${response.status}`);
  }
  const temporary = `${destination}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
  await fs.rename(temporary, destination);
}

async function copyAgent(relative = "") {
  const sourceDir = path.join(agentSource, relative);
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const slashed = `${childRelative}${entry.isDirectory() ? "/" : ""}`;
    if (SKIP_FILES.has(entry.name)) continue;
    if (SKIP_PREFIXES.some((prefix) => slashed.startsWith(prefix))) continue;
    if (entry.name.endsWith(".pyc")) continue;
    const from = path.join(agentSource, childRelative);
    const to = path.join(stage, "agent", childRelative);
    if (entry.isDirectory()) {
      await fs.mkdir(to, { recursive: true });
      await copyAgent(childRelative);
    } else if (entry.isFile()) {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(from, to);
    }
  }
}

async function directorySize(dir) {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(full);
    else if (entry.isFile()) total += (await fs.stat(full)).size;
  }
  return total;
}

async function main() {
  if (process.platform !== "win32") {
    fail("this bundler currently produces the Windows release only");
  }

  log(`staging into ${stage}`);
  await fs.rm(stage, { recursive: true, force: true });
  await fs.mkdir(stage, { recursive: true });

  // 1. The interpreter.
  const archive = path.join(cache, path.basename(decodeURIComponent(RUNTIME_URL)));
  await download(RUNTIME_URL, archive);
  const extracted = path.join(cache, "extracted");
  await fs.rm(extracted, { recursive: true, force: true });
  await fs.mkdir(extracted, { recursive: true });
  log("extracting the interpreter");
  // Relative paths and `--force-local`: GNU tar reads `G:\...` as `host:path`
  // and tries to resolve the drive letter as a remote machine.
  run("tar", ["-xzf", path.basename(archive), "-C", "extracted"], {
    cwd: cache,
  });
  const pythonTree = path.join(extracted, "python");
  if (!existsSync(path.join(pythonTree, "python.exe"))) {
    fail("the downloaded runtime did not contain python/python.exe");
  }
  await fs.mkdir(path.join(stage, "runtime"), { recursive: true });
  await fs.cp(pythonTree, path.join(stage, "runtime", "python"), { recursive: true });
  const python = path.join(stage, "runtime", "python", "python.exe");

  // 2. Dependencies, into the bundled interpreter itself. `python_env.rs` only
  //    has to name the executable; site-packages travels with it.
  const requirements = path.join(agentSource, "requirements.txt");
  log("installing agent requirements (this is the long step)");
  run(
    python,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-warn-script-location",
      "-r",
      requirements,
    ],
    { cwd: agentSource },
  );

  // 3. Playwright's browser, outside the interpreter so it can be replaced.
  //
  // Installed into a cache and then copied, so a rebuild does not download
  // 450 MB of Chromium again. `--no-shell` skips the headless shell: `browse`
  // launches a real window (that is the whole point of it), and the shell is
  // another 288 MB that nothing in this product starts.
  const browsers = path.join(stage, "ms-playwright");
  const browserCache = path.join(cache, "ms-playwright");
  if (withBrowser) {
    log("installing the Chromium that `browse` drives");
    run(python, ["-m", "playwright", "install", "chromium", "--no-shell"], {
      cwd: agentSource,
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserCache },
    });
    // Copied to a path that does not exist yet: Node's `cp` nests a directory
    // *inside* an existing destination, which would produce
    // `ms-playwright/ms-playwright/chromium-\u{1}` and a browser Playwright cannot
    // find.
    await fs.rm(browsers, { recursive: true, force: true });
    await fs.cp(browserCache, browsers, { recursive: true });
  } else {
    await fs.mkdir(browsers, { recursive: true });
  }

  // 4. The agent itself.
  log("copying the agent source");
  await fs.mkdir(path.join(stage, "agent"), { recursive: true });
  await copyAgent();

  // 5. Caches and fixtures that pip's wheels and the interpreter ship but a
  //    running worker never reads. They cost a few hundred megabytes, and an
  //    installer pays for every one of them twice (once on disk, once in the
  //    download).
  log("pruning caches");
  run(python, [
    "-c",
    "import os, shutil, sys\n" +
      "root = sys.argv[1]\n" +
      "for base, dirs, _files in os.walk(root):\n" +
      "    for name in list(dirs):\n" +
      "        full = os.path.join(base, name)\n" +
      "        if name == '__pycache__':\n" +
      "            shutil.rmtree(full, ignore_errors=True)\n" +
      "            dirs.remove(name)\n" +
      "for relative in ('Lib/test', 'Lib/ensurepip', 'Lib/idlelib', 'Lib/turtledemo', 'Lib/distutils'):\n" +
      "    shutil.rmtree(os.path.join(root, 'runtime', 'python', relative), ignore_errors=True)\n",
    stage,
  ]);

  // 6. Wake models, only when this checkout has them. `wake.rs` reports the
  //    missing-detector case as a sentence rather than crashing, so a checkout
  //    without them still builds.
  const requiredWake = [
    "wake/sherpa-kws",
    "wake/asr-offline",
    "wake/keywords_actual_voice.txt",
  ];
  for (const item of requiredWake) {
    const present = existsSync(path.join(agentSource, item));
    log(`${present ? "included" : "MISSING"} ${item}`);
  }

  const manifest = {
    builtAt: new Date().toISOString(),
    runtime: decodeURIComponent(RUNTIME_URL),
    browser: withBrowser,
    python: "python.exe",
  };
  await fs.writeFile(path.join(stage, "bundle.json"), JSON.stringify(manifest, null, 2));
  const megabytes = ((await directorySize(stage)) / (1024 * 1024)).toFixed(0);
  log(`done: ${stage} (${megabytes} MB)`);
}

await main();
