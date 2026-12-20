"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const pc = require("../hooks/pid-cache");

const NS = "android-lock-test";
const CWD = "/repo/android-lock-test";

function runWriter({ dir, operation, sessionId, pid, iterations = 1 }) {
  const modulePath = require.resolve("../hooks/pid-cache");
  const script = `
    "use strict";
    const [modulePath, dir, operation, namespace, sessionId, cwd, pidRaw, countRaw] = process.argv.slice(1);
    const pc = require(modulePath);
    pc.__setCacheDirForTests(dir);
    const pid = Number(pidRaw);
    const count = Number(countRaw);
    const results = [];
    for (let i = 0; i < count; i++) {
      const subset = {
        stablePid: pid + i,
        agentPid: pid + i + 1,
        headless: operation === "promote",
        detectedEditor: "termux-test",
      };
      const result = operation === "write"
        ? pc.writePidCacheV2(namespace, sessionId, cwd, subset)
        : pc.writePidCacheV2IfAbsent(namespace, sessionId, cwd, subset);
      if (result === false) {
        process.stderr.write("writer returned false");
        process.exit(2);
      }
      results.push(result);
    }
    process.stdout.write(JSON.stringify(results));
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "-e", script, modulePath, dir, operation, NS, sessionId, CWD,
      String(pid), String(iterations),
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) {
        reject(new Error(`writer exited code=${code} signal=${signal || "none"}: ${stderr}`));
        return;
      }
      try { resolve(JSON.parse(stdout)); }
      catch (err) { reject(err); }
    });
  });
}

test("Android v2 writers coordinate across processes and preserve atomic reads", {
  skip: process.platform !== "android",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pidcache-android-lock-"));
  pc.__setCacheDirForTests(dir);
  t.after(() => {
    pc.__setCacheDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const promotionSid = `promotion-${process.pid}`;
  const promotionResults = await Promise.all(
    Array.from({ length: 5 }, (_, i) => runWriter({
      dir, operation: "promote", sessionId: promotionSid, pid: 1000 + i * 10,
    }))
  );
  const outcomes = promotionResults.map((result) => result[0]);
  assert.equal(outcomes.filter((value) => value === "created").length, 1);
  assert.equal(outcomes.filter((value) => value === "exists").length, 4);
  assert.ok(pc.readPidCacheV2(NS, promotionSid, CWD));

  const promotionFile = pc.cacheFilePathV2(NS, promotionSid, CWD);
  const lockFile = path.join(dir, `.${path.basename(promotionFile)}.lock`);
  assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(lockFile), true, "persistent lock file is the shared rendezvous");
  assert.equal(
    fs.readdirSync(dir).some((name) => name.startsWith(`.${path.basename(promotionFile)}.`) && name.endsWith(".tmp")),
    false,
    "atomic writer leaves no temporary files"
  );

  const raceSid = `fresh-race-${process.pid}`;
  const [freshResult, stalePromotionResult] = await Promise.all([
    runWriter({ dir, operation: "write", sessionId: raceSid, pid: 9000 }),
    runWriter({ dir, operation: "promote", sessionId: raceSid, pid: 2000 }),
  ]);
  assert.deepEqual(freshResult, [true]);
  assert.ok(["created", "exists"].includes(stalePromotionResult[0]));
  assert.equal(
    pc.readPidCacheV2(NS, raceSid, CWD).stablePid,
    9000,
    "the authoritative fresh writer must win regardless of lock acquisition order"
  );

  const readerSid = `reader-race-${process.pid}`;
  assert.equal(pc.writePidCacheV2(NS, readerSid, CWD, {
    stablePid: 3000, agentPid: 3001, headless: false, detectedEditor: "initial",
  }), true);
  let finished = false;
  const writes = Promise.all([
    runWriter({ dir, operation: "write", sessionId: readerSid, pid: 4000, iterations: 5 }),
    runWriter({ dir, operation: "write", sessionId: readerSid, pid: 5000, iterations: 5 }),
  ]);
  writes.then(() => { finished = true; }, () => { finished = true; });
  while (!finished) {
    const snapshot = pc.readPidCacheV2(NS, readerSid, CWD);
    assert.ok(snapshot, "lock-free readers must always see a complete JSON generation");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await writes;
  assert.ok(pc.readPidCacheV2(NS, readerSid, CWD));
});
