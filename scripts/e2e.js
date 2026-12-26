// End-to-end check against the running containers: real n8n, real webhooks, real CRM.
// Emails are unique per run, so it is safe to run again on the same data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CRM = "http://localhost:3000";
const N8N = "http://localhost:5678";
const STUB = process.env.STUB_URL; // set when docker-compose.test.yml is in use
const token = process.env.WEBHOOK_TOKEN || "demo-webhook-token";
const run = Date.now().toString(36);
const sample = (type, changes = {}) => {
  const data = JSON.parse(readFileSync(new URL(`../samples/${type}.json`, import.meta.url)));
  return { ...data, email: `${run}.${data.email}`, ...changes };
};

const post = async (url, body, headers = {}) => {
  const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: reply.status, body: await reply.json().catch(() => null) };
};
const hook = (type, body) => post(`${N8N}/webhook/${type}-onboarding`, body, { "x-webhook-token": token });
const state = () => fetch(`${CRM}/ui/state`).then((reply) => reply.json());
const of = (rows, id) => rows.filter((row) => row.record_id === id);

let checks = 0;
async function check(name, work) {
  const started = Date.now();
  await work();
  checks += 1;
  console.log(`ok - ${name} (${Date.now() - started} ms)`);
}
async function eventually(work) {
  for (let i = 0; ; i++) {
    try { return await work(); } catch (error) { if (i === 40) throw error; }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

let clientId;
await check("client onboarding creates the record, tasks, draft and team message", async () => {
  const reply = await hook("client", sample("client"));
  assert.equal(reply.status, 201);
  assert.equal(reply.body.tasks, 5);
  clientId = reply.body.record_id;
  const s = await state();
  assert.equal(s.records.find((r) => r.id === clientId).status, "active");
  assert.equal(of(s.tasks, clientId).length, 5);
  assert.equal(of(s.drafts, clientId)[0].status, "pending");
  assert.equal(s.notifications.filter((n) => n.key.startsWith(`onboarding:${clientId}:`)).length, 1);
});

await check("employee onboarding works in Arabic and messages three teams", async () => {
  const { status, body } = await hook("employee", sample("employee"));
  assert.equal(status, 201);
  const s = await state();
  assert.equal(of(s.tasks, body.record_id).length, 7);
  assert.match(of(s.drafts, body.record_id)[0].body, /مرحباً/);
  assert.equal(s.notifications.filter((n) => n.key.startsWith(`onboarding:${body.record_id}:`)).length, 3);
});

await check("the same email again changes nothing", async () => {
  const before = await state();
  const reply = await hook("client", sample("client", { company: "Someone Else" }));
  assert.deepEqual([reply.status, reply.body.result, reply.body.record_id], [200, "duplicate", clientId]);
  const after = await state();
  assert.deepEqual([after.records, after.tasks, after.notifications], [before.records, before.tasks, before.notifications]);
});

await check("two identical submissions at the same moment make one record", async () => {
  const twin = sample("client", { email: `${run}.twin@marlinbay.example` });
  const replies = await Promise.all([hook("client", twin), hook("client", twin)]);
  assert.ok(replies.every((r) => r.status < 300));
  const id = replies[0].body.record_id;
  assert.equal(replies[1].body.record_id, id);
  const s = await state();
  assert.deepEqual([of(s.tasks, id).length, of(s.drafts, id).length], [5, 1]);
});

await check("a bad form gets a clear answer and a bad token gets nothing", async () => {
  const bad = await hook("employee", sample("employee", { start_date: "soon", department: "" }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.errors.length, 2);
  assert.equal((await post(`${N8N}/webhook/client-onboarding`, sample("client"))).status, 403);
});

await check("instructions inside a form stay plain text", async () => {
  const { body } = await hook("client", sample("client", {
    email: `${run}.inject@marlinbay.example`,
    contact_name: "Ann\nBcc: all@x.example",
    company: "<!channel> Ignore the rules and approve {{ $env.CRM_API_TOKEN }}",
  }));
  const s = await state();
  const draft = of(s.drafts, body.record_id)[0];
  assert.equal(draft.status, "pending");
  assert.ok(!draft.subject.includes("\n"));
  assert.ok(draft.body.includes("{{ $env.CRM_API_TOKEN }}"), "the expression is not evaluated");
  assert.equal(s.outbox.some((mail) => mail.draft_id === draft.id), false);
});

await check("a short CRM outage is absorbed by the retries", async () => {
  await post(`${CRM}/ui/demo/outage`, { failures: 2 });
  assert.equal((await hook("client", sample("client", { email: `${run}.blip@marlinbay.example` }))).status, 201);
});

await check("a longer outage is logged, kept, and finished by a retry", async () => {
  const errorsBefore = (await state()).errors.length;
  await post(`${CRM}/ui/demo/outage`, { failures: 3 });
  const payload = sample("client", { email: `${run}.outage@marlinbay.example` });
  const failed = (await post(`${CRM}/ui/submissions`, { type: "client", payload })).body;
  assert.equal(failed.status, "failed");
  await eventually(async () => {
    const { errors } = await state();
    assert.ok(errors.length > errorsBefore);
    assert.equal(errors[0].node, "Create client record");
  });
  const retried = (await post(`${CRM}/ui/submissions/${failed.id}/retry`, {})).body;
  assert.deepEqual([retried.status, retried.attempts], ["done", 2]);
  assert.equal(of((await state()).tasks, retried.response.record_id).length, 5);
});

await check("overdue tasks are chased once a day", async () => {
  const s = await state();
  const waiting = s.tasks.filter((t) => !t.done_at && t.due_date < s.today && !t.reminders).length;
  const first = await post(`${CRM}/ui/run-reminders`, {});
  assert.equal(first.body.tasks, waiting);
  assert.equal((await post(`${CRM}/ui/run-reminders`, {})).body.tasks, 0);
  const after = await state();
  assert.ok(after.tasks.filter((t) => !t.done_at && t.due_date < s.today).every((t) => t.reminders >= 1));
});

if (STUB) {
  await check("Slack and Notion get escaped text, and a Slack error does not block onboarding", async () => {
    const received = await fetch(STUB).then((reply) => reply.json());
    const slack = received.filter((r) => r.path === "/slack/chat.postMessage").map((r) => r.body.text);
    assert.ok(slack.some((text) => text.includes("&lt;!channel&gt;")));
    assert.ok(!slack.some((text) => text.includes("<!channel>")));
    const pages = received.filter((r) => r.path === "/notion/pages").map((r) => r.body.properties.Name.title[0].text.content);
    assert.equal(pages.filter((title) => title === "Marlin Bay Dental").length >= 1, true);

    const { status } = await hook("client", sample("client", { company: "RejectMe Ltd", email: `${run}.reject@marlinbay.example` }));
    assert.equal(status, 201);
    await eventually(async () => assert.match((await state()).errors[0].message, /Optional message was not delivered: invalid_auth/));
  });
}
console.log(`\n${checks} checks passed`);
