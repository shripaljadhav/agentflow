import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type {
  AttachmentUpload,
  CreateTicketInput,
  Ticket,
  TicketRef,
  TrackerAdapter,
  TriageLabel,
} from "../src/trackers/types.js";

/** A fresh temp directory, removed by the returned cleanup function. */
export function tempDir(prefix = "agentflow-test-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface FakeTicket extends Ticket {
  kind: CreateTicketInput["kind"];
  parentId?: string;
  dependsOn: string[];
  comments: string[];
  attachments: string[];
}

/**
 * An in-memory tracker. `failOnCreate: n` makes the nth createTicket call
 * (1-based) throw, to simulate a crash or expired token mid-seed.
 */
export class FakeTracker implements TrackerAdapter {
  readonly name = "fake";
  readonly tickets = new Map<string, FakeTicket>();
  createCalls = 0;
  linkCalls = 0;
  failOnCreate?: number;
  failOnLink?: number;
  private nextId = 1;

  async checkAccess() {
    return { ok: true as const };
  }

  async getTicket(id: string): Promise<Ticket> {
    const t = this.tickets.get(id);
    if (!t) throw new Error(`No ticket ${id}`);
    return t;
  }

  async listByLabel(label: TriageLabel): Promise<TicketRef[]> {
    return [...this.tickets.values()].filter((t) => t.labels.includes(label)).map((t) => ({ id: t.id }));
  }

  async createTicket(input: CreateTicketInput): Promise<TicketRef> {
    this.createCalls++;
    if (this.failOnCreate === this.createCalls) throw new Error("simulated crash during createTicket");
    const id = String(this.nextId++);
    this.tickets.set(id, {
      id,
      title: input.title,
      description: input.body,
      labels: [...(input.labels ?? [])],
      state: "open",
      kind: input.kind,
      parentId: input.parentId,
      dependsOn: [],
      comments: [],
      attachments: [],
    });
    return { id, url: `fake://ticket/${id}` };
  }

  async linkDependency(id: string, dependsOnId: string): Promise<void> {
    this.linkCalls++;
    if (this.failOnLink === this.linkCalls) throw new Error("simulated crash during linkDependency");
    (await this.ticket(id)).dependsOn.push(dependsOnId);
  }

  async addLabel(id: string, label: string) {
    const t = await this.ticket(id);
    if (!t.labels.includes(label)) t.labels.push(label);
  }

  async removeLabel(id: string, label: string) {
    const t = await this.ticket(id);
    t.labels = t.labels.filter((l) => l !== label);
  }

  async updateDescription(id: string, body: string) {
    (await this.ticket(id)).description = body;
  }

  async addComment(id: string, body: string) {
    (await this.ticket(id)).comments.push(body);
  }

  async attachFile(id: string, upload: AttachmentUpload) {
    (await this.ticket(id)).attachments.push(upload.fileName);
    return { url: `fake://file/${upload.fileName}` };
  }

  async markInProgress(id: string) {
    (await this.ticket(id)).state = "in-progress";
  }

  async markResolved(id: string) {
    (await this.ticket(id)).state = "resolved";
  }

  private async ticket(id: string): Promise<FakeTicket> {
    const t = this.tickets.get(id);
    if (!t) throw new Error(`No ticket ${id}`);
    return t;
  }
}

/** Serves a directory of static files on a random local port. */
export async function serveStatic(root: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const file = path.join(root, decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/\/$/, "/index.html"));
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html" : "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return listen(server);
}

/**
 * A stand-in for the Anthropic Messages API: answers every streaming
 * request with the next text in `replies` (the last one repeats), with the
 * given stop reason. Records each request body.
 */
export async function mockAnthropic(
  replies: { text: string; stopReason?: string }[],
): Promise<{ url: string; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", {
        message: {
          id: `msg_${requests.length}`, type: "message", role: "assistant", model: "claude-opus-5-5",
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
        },
      });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply.text } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: reply.stopReason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  const { url, close } = await listen(server);
  return { url, requests, close };
}

function listen(server: http.Server): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
