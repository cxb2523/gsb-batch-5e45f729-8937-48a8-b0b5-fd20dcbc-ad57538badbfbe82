// Tiny static server + test runner for the UI/engine tests.
//   node ui-tests/run.cjs
// Starts a local server on a free port, points both suites at it, runs them in
// sequence, and exits non-zero if either fails.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { ensureFixtures } = require("./make-fixtures.cjs");

ensureFixtures();

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 5392);
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wav": "audio/wav"
};

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split("?")[0]);
  if (p === "/") p = "/src/index.html";
  const full = path.resolve(path.join(ROOT, p));
  if (!full.startsWith(ROOT)) {
    res.writeHead(403);
    res.end();
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(full)] || "application/octet-stream" });
    res.end(data);
  });
});

function runFile(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, file)], {
      cwd: ROOT,
      env: {
        ...process.env,
        TEST_URL: `http://127.0.0.1:${PORT}/src/index.html`,
        AUDIO_BASE: `http://127.0.0.1:${PORT}/ui-tests/audio/`
      },
      stdio: "inherit"
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

server.listen(PORT, "127.0.0.1", async () => {
  let failed = 0;
  console.log("\n=== unit (mixplan) ===");
  failed += await runFile(["--test", path.join("ui-tests", "mixplan.test.mjs")]);
  for (const file of ["browser_test.cjs", "engine_test.cjs"]) {
    console.log(`\n=== ${file} ===`);
    failed += await run(file);
  }
  server.close();
  process.exit(failed === 0 ? 0 : 1);
});
