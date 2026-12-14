// `mozart portfolio serve`: a read-only page over every project in the portfolio (src/portfolio.ts).
// It reads ledgers and links to each project's own dashboard; it runs no commands.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { portfolioSummary } from "../portfolio.ts";
import { indexHtml, staticFile } from "./static.ts";

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export class PortfolioServer {
  private server: Server | undefined;
  private readonly port: number;
  private readonly dirs: (() => string[]) | undefined;

  /** `dirs` overrides the projects listed in portfolio.yaml (tests). */
  constructor(opts: { port: number; dirs?: () => string[] }) {
    this.port = opts.port;
    this.dirs = opts.dirs;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(this.port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    // Only this machine, and only under our own host name (guards against DNS rebinding).
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? ""))
      return send(res, 403, { error: "bad host" });
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return void res.end(indexHtml("", true, "/web/portfolio.ts"));
    }
    if (path === "/api/portfolio") return send(res, 200, portfolioSummary(this.dirs?.()));
    const file = staticFile(path);
    if (file) {
      res.writeHead(200, { "content-type": file.type, "cache-control": "no-cache" });
      return void res.end(file.body);
    }
    send(res, 404, { error: "not found" });
  }
}
