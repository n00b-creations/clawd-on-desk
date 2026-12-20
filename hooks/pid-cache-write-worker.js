"use strict";

// Invoked only by hooks/pid-cache.js through flock -F. The lock is held by this
// process for its entire lifetime. Payload JSON travels on stdin, not argv.
const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./json-utils");

function destinationExists(file) {
  try {
    fs.lstatSync(file); // includes dangling symlinks; never follow the target
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length !== 2) throw new Error("invalid worker arguments");
  const [operation, file] = args;
  if (operation !== "write" && operation !== "write-if-absent") {
    throw new Error("invalid worker operation");
  }
  if (!path.isAbsolute(file)) throw new Error("cache path must be absolute");

  const raw = fs.readFileSync(0, "utf8");
  if (Buffer.byteLength(raw, "utf8") > 64 * 1024) {
    throw new Error("cache payload too large");
  }
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("cache payload must be an object");
  }

  if (operation === "write-if-absent" && destinationExists(file)) {
    process.stdout.write("exists");
  } else {
    writeJsonAtomic(file, payload);
    process.stdout.write(operation === "write-if-absent" ? "created" : "written");
  }
} catch {
  process.exitCode = 1;
}
