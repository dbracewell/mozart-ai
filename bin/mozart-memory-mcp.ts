#!/usr/bin/env node
// The mozart-memory MCP server for one project (src/memory/mcp.ts). Mozart starts it for Claude Code
// runs through --mcp-config:  node bin/mozart-memory-mcp.ts --repo <project>   (env MOZART_RUN_ID).
import { resolve } from "node:path";
import { Ledger } from "../src/ledger/ledger.ts";
import { MemoryServer, serveStdio } from "../src/memory/mcp.ts";

const i = process.argv.indexOf("--repo");
const repo = resolve(i >= 0 ? process.argv[i + 1]! : ".");
await serveStdio(new MemoryServer(new Ledger(repo), process.env.MOZART_RUN_ID));
