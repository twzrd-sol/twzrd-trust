#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { run } from "./run.js";

process.exitCode = await run(process.argv.slice(2), {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  stdin: () => readFileSync(0, "utf8"),
});
