// A small mock CRM. Two groups of routes, kept apart on purpose:
//   /api/*  for n8n, needs the bearer token. It can create drafts but has no way to approve one.
//   /ui/*   for the person using the dashboard, including approving drafts.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { timingSafeEqual, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.js";
import { seed } from "./seed.js";

const PAGES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const digest = (text) => createHash("sha256").update(text).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));

function requireText(body, fields, max = 500) {
  for (const field of fields) {
    const value = body?.[field];
    if (typeof value !== "string" || !value.trim() || value.length > max) {
      throw new HttpError(400, `${field} must be text of 1-${max} characters`);
    }
  }
}

async function readJson(req) {
  // Browsers cannot send JSON to another origin without a preflight, which we never approve.
  // That stops other websites from pressing "approve" on a dashboard running on localhost.
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send JSON");
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 100_000) throw new HttpError(413, "Body too large");
  }
  let body;
  try { body = JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON"); }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Send a JSON object");
  return body;
}

export function createCrm({ db, apiToken, webhookToken, n8nUrl, demoMode = false, integrations = {}, fetch = globalThis.fetch }) {
  let failuresLeft = 0; // "Simulate CRM outage" sets this

  const callN8n = (path, payload) => fetch(`${n8nUrl}/webhook/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-token": webhookToken },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });

  async function deliver({ id, type, payload }) {
    let status = "failed", response;
    try {
      const reply = await callN8n(`${type}-onboarding`, payload);
      response = await reply.json().catch(() => ({ message: `n8n answered ${reply.status}` }));
      if (reply.ok) status = response.result === "duplicate" ? "duplicate" : "done";
      else if (reply.status === 400) status = "rejected"; // bad input: retrying would not help
    } catch (error) {
      response = { message: `Could not reach n8n: ${error.message}` };
    }
    db.finishSubmission(id, status, response);
    return db.getSubmission(id);
  }

  const recordFor = (id) => db.getRecord(id) ?? (() => { throw new HttpError(404, "No such record"); })();
  const must = (ok, message) => { if (!ok) throw new HttpError(409, message); return { ok: true }; };

  const routes = {
    // --- n8n ---
    "POST /api/records": (_, body) => {
      requireText(body, ["name", "email"], 200);
      if (!["client", "employee"].includes(body.type)) throw new HttpError(400, "type must be client or employee");
      if (!EMAIL.test(body.email)) throw new HttpError(400, "email is not valid");
      const language = body.language === "ar" ? "ar" : "en";
      const { record, created } = db.createRecord({ ...body, language });
      return [created ? 201 : 200, { record, created, today: db.today() }];
    },
    "POST /api/records/:id/tasks": (id, body) => {
      recordFor(id);
      if (!Array.isArray(body.tasks) || !body.tasks.length || body.tasks.length > 50) throw new HttpError(400, "tasks must be a list of 1-50");
      for (const task of body.tasks) {
        requireText(task, ["key", "title", "owner", "due_date"], 200);
        if (!DATE.test(task.due_date)) throw new HttpError(400, "due_date must be YYYY-MM-DD");
      }
      return { added: db.addTasks(id, body.tasks) };
    },
    "POST /api/records/:id/draft": (id, body) => {
      recordFor(id);
      requireText(body, ["subject"], 300);
      requireText(body, ["body"], 5000);
      return { created: db.addDraft(id, { ...body, language: body.language === "ar" ? "ar" : "en" }) };
    },
    "POST /api/records/:id/activate": (id) => { recordFor(id); return { ok: db.activateRecord(id) }; },
    "POST /api/notifications": (_, body) => {
      requireText(body, ["key", "channel"], 200);
      requireText(body, ["text"], 3000);
      return { created: db.addNotification(body), integrations };
    },
    "GET /api/tasks/overdue": () => ({ today: db.today(), tasks: db.overdueTasks(db.today()) }),
    "POST /api/reminders": (_, body) => {
      if (!Array.isArray(body.task_ids) || !body.task_ids.every(Number.isInteger) || !DATE.test(body.day)) throw new HttpError(400, "Send task_ids and day");
      return { marked: db.markReminded(body.task_ids, body.day) };
    },
    "POST /api/errors": (_, body) => {
      requireText(body, ["workflow", "node"], 200);
      requireText(body, ["message"], 2000);
      db.logError(body);
      return [201, { ok: true }];
    },

    // --- dashboard ---
    "GET /ui/state": () => ({ ...db.state(), demoMode, integrations: { slack: !!integrations.slack, notion: !!integrations.notion } }),
    "POST /ui/submissions": async (_, { type, payload }) => {
      if (!["client", "employee"].includes(type) || typeof payload !== "object" || !payload) throw new HttpError(400, "Send type and payload");
      return deliver({ id: db.addSubmission(type, payload), type, payload });
    },
    "POST /ui/submissions/:id/retry": async (id) => {
      const submission = db.claimSubmission(id);
      if (!submission) throw new HttpError(409, "Only failed submissions can be retried");
      return deliver(submission);
    },
    "POST /ui/drafts/:id/edit": (id, body) => {
      requireText(body, ["subject"], 300);
      requireText(body, ["body"], 5000);
      if (/[\r\n]/.test(body.subject)) throw new HttpError(400, "subject must be one line");
      return must(db.editDraft(id, body), "Draft was already decided");
    },
    "POST /ui/drafts/:id/approve": (id) => must(db.decideDraft(id, "approved"), "Draft was already decided"),
    "POST /ui/drafts/:id/reject": (id) => must(db.decideDraft(id, "rejected"), "Draft was already decided"),
    "POST /ui/tasks/:id": (id, body) => must(db.setTaskDone(id, body.done === true), "No such task"),
    "POST /ui/run-reminders": async () => {
      const reply = await callN8n("run-reminders", {}).catch((error) => { throw new HttpError(502, `Could not reach n8n: ${error.message}`); });
      if (!reply.ok) throw new HttpError(502, `n8n answered ${reply.status}`);
      return reply.json();
    },
    "POST /ui/demo/outage": (_, body) => {
      if (!demoMode) throw new HttpError(404, "Not found");
      failuresLeft = Math.min(Math.max(Number(body.failures) || 0, 0), 20);
      return { failures: failuresLeft };
    },
  };

  async function handle(req) {
    const { pathname } = new URL(req.url, "http://crm");
    const id = Number(pathname.match(/\/(\d+)(?=\/|$)/)?.[1]);
    const route = routes[`${req.method} ${pathname.replace(/\/\d+(?=\/|$)/, "/:id")}`];
    if (pathname.startsWith("/api/")) {
      if (!sameSecret(req.headers.authorization ?? "", `Bearer ${apiToken}`)) throw new HttpError(401, "Bad or missing token");
      if (pathname.startsWith("/api/records") && failuresLeft > 0) {
        failuresLeft -= 1;
        throw new HttpError(503, "Simulated CRM outage");
      }
    }
    if (!route) throw new HttpError(404, "Not found");
    const result = await route(id, req.method === "POST" ? await readJson(req) : undefined);
    return Array.isArray(result) ? result : [200, result];
  }

  return createServer(async (req, res) => {
    res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'");
    res.setHeader("x-content-type-options", "nosniff");
    try {
      if (req.method === "GET" && req.url === "/health") return res.end("ok");
      const page = req.method === "GET" && PAGES[new URL(req.url, "http://crm").pathname];
      if (page) {
        res.setHeader("content-type", page[1]);
        return res.end(await readFile(new URL(`./public/${page[0]}`, import.meta.url)));
      }
      const [status, body] = await handle(req);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    } catch (error) {
      if (!error.status) console.error(error);
      res.writeHead(error.status ?? 500, { "content-type": "application/json" })
        .end(JSON.stringify({ error: error.status ? error.message : "Internal error" }));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const db = openDb(env.DB_PATH || "crm.db", env.TIMEZONE || "Asia/Dubai");
  seed(db);
  // Non-secret settings only. The Slack and Notion tokens live in n8n's encrypted credentials.
  const integrations = {
    slack: env.SLACK_CHANNEL ? { url: env.SLACK_API_URL || "https://slack.com/api", channel: env.SLACK_CHANNEL } : null,
    notion: env.NOTION_DATA_SOURCE_ID ? { url: env.NOTION_API_URL || "https://api.notion.com/v1", data_source_id: env.NOTION_DATA_SOURCE_ID } : null,
  };
  const port = Number(env.PORT || 3000);
  createCrm({
    db, integrations,
    apiToken: env.CRM_API_TOKEN || "demo-crm-token",
    webhookToken: env.WEBHOOK_TOKEN || "demo-webhook-token",
    n8nUrl: env.N8N_URL || "http://localhost:5678",
    demoMode: env.DEMO_MODE === "true",
  }).listen(port, () => console.log(`Mock CRM on http://localhost:${port}`));
}
