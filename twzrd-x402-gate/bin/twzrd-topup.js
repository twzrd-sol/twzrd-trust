#!/usr/bin/env node
/** Look at, check or close recorded OpenRouter credit top-ups. Never pays. */
import { runTopupCli } from "../dist/topup-cli.js";

process.exitCode = await runTopupCli(process.argv.slice(2));
