// Stands in for Slack and Notion in the end-to-end test. It records each request, checks the parts
// those APIs require, and answers in their format. GET / returns what was received.
import { createServer } from "node:http";

const received = [];
createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET") return res.end(JSON.stringify(received));
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = JSON.parse(text);
  received.push({ path: req.url, body });
  if (req.url === "/slack/chat.postMessage") {
    // Slack reports most errors with status 200 and ok: false.
    const ok = req.headers.authorization === "Bearer test-slack" && !!body.channel && !body.text.includes("RejectMe");
    return res.end(JSON.stringify(ok ? { ok } : { ok, error: "invalid_auth" }));
  }
  const ok = req.url === "/notion/pages" && req.headers.authorization === "Bearer test-notion" && req.headers["notion-version"] && body.parent?.data_source_id;
  res.writeHead(ok ? 200 : 400).end(JSON.stringify(ok ? { object: "page", id: "p1" } : { object: "error", status: 400 }));
}).listen(4000);
