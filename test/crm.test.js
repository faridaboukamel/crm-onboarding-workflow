import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { openDb } from "../crm/db.js";
import { createCrm } from "../crm/server.js";

const TOKEN = "test-token";
const person = { type: "client", name: "Acme", email: "a@acme.example", language: "en", details: {} };

// Starts a real server on a free port. `n8n` stands in for the webhook call.
async function start(t, n8n = async () => Response.json({ result: "done" }, { status: 201 })) {
  const db = openDb();
  const server = createCrm({ db, apiToken: TOKEN, webhookToken: "hook", n8nUrl: "http://n8n", demoMode: true, fetch: n8n });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const reply = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
    return { status: reply.status, body: await reply.json() };
  };
  return { db, call, api: (method, path, body) => call(method, path, body, { authorization: `Bearer ${TOKEN}` }) };
}

test("the API needs the token", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("POST", "/api/records", person)).status, 401);
  assert.equal((await call("POST", "/api/records", person, { authorization: "Bearer wrong" })).status, 401);
});

test("one record per email and type, ignoring case", async (t) => {
  const { api, db } = await start(t);
  const first = await api("POST", "/api/records", person);
  const second = await api("POST", "/api/records", { ...person, email: "A@ACME.example", name: "Changed" });
  assert.deepEqual([first.status, second.status], [201, 200]);
  assert.equal(second.body.record.id, first.body.record.id);
  assert.equal(second.body.record.name, "Acme", "a duplicate must not overwrite the original");
  assert.equal((await api("POST", "/api/records", { ...person, type: "employee" })).status, 201);
  assert.equal(db.state().records.length, 2);
});

test("repeating a step adds nothing twice", async (t) => {
  const { api, db } = await start(t);
  const { body: { record } } = await api("POST", "/api/records", person);
  const tasks = [{ key: "a", title: "A", owner: "hr", due_date: "2026-01-01" }];
  const draft = { subject: "Hi", body: "Hello", language: "en" };
  const note = { key: "k", channel: "#hr", text: "hello" };
  for (let i = 0; i < 2; i++) {
    await api("POST", `/api/records/${record.id}/tasks`, { tasks });
    await api("POST", `/api/records/${record.id}/draft`, draft);
    await api("POST", "/api/notifications", note);
  }
  const state = db.state();
  assert.deepEqual([state.tasks.length, state.drafts.length, state.notifications.length], [1, 1, 1]);
});

test("n8n's token cannot approve a draft, and approving twice sends once", async (t) => {
  const { api, call, db } = await start(t);
  const { body: { record } } = await api("POST", "/api/records", person);
  await api("POST", `/api/records/${record.id}/draft`, { subject: "Hi", body: "Hello" });
  assert.equal((await api("POST", "/api/drafts/1/approve", {})).status, 404);
  assert.equal(db.state().outbox.length, 0);

  assert.equal((await call("POST", "/ui/drafts/1/edit", { subject: "Hi there", body: "Edited" })).status, 200);
  const replies = await Promise.all([1, 2].map(() => call("POST", "/ui/drafts/1/approve", {})));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.equal(db.state().outbox.length, 1);
  assert.equal(db.state().outbox[0].body, "Edited");
  assert.equal((await call("POST", "/ui/drafts/1/edit", { subject: "x", body: "x" })).status, 409);
});

test("another website cannot post to the dashboard with a plain form", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("POST", "/ui/drafts/1/approve", {}, { "content-type": "text/plain" })).status, 415);
});

test("overdue tasks are listed until reminded, and again the next day", async (t) => {
  const { db } = await start(t);
  const { record } = db.createRecord(person);
  db.addTasks(record.id, [
    { key: "late", title: "Late", owner: "hr", due_date: "2026-03-01" },
    { key: "today", title: "Today", owner: "hr", due_date: "2026-03-05" },
    { key: "done", title: "Done", owner: "hr", due_date: "2026-03-01" }]);
  db.setTaskDone(3, true);
  const overdue = db.overdueTasks("2026-03-05");
  assert.deepEqual(overdue.map((task) => [task.title, task.days_late]), [["Late", 4]]);
  assert.equal(db.markReminded([1], "2026-03-05"), 1);
  assert.equal(db.markReminded([1], "2026-03-05"), 0);
  assert.equal(db.overdueTasks("2026-03-05").length, 0);
  assert.deepEqual(db.overdueTasks("2026-03-06").map((task) => task.title), ["Late", "Today"]);
});

test("a failed submission is kept and can be retried; a rejected one cannot", async (t) => {
  let reply = () => Response.json({ message: "Error in workflow" }, { status: 500 });
  const { call } = await start(t, async () => reply());
  const failed = await call("POST", "/ui/submissions", { type: "client", payload: { company: "Acme" } });
  assert.equal(failed.body.status, "failed");

  reply = () => { throw new Error("connection refused"); };
  assert.equal((await call("POST", "/ui/submissions/1/retry", {})).body.status, "failed");
  reply = () => Response.json({ result: "done" }, { status: 201 });
  const retried = await call("POST", "/ui/submissions/1/retry", {});
  assert.deepEqual([retried.body.status, retried.body.attempts], ["done", 3]);
  assert.equal((await call("POST", "/ui/submissions/1/retry", {})).status, 409);

  reply = () => Response.json({ result: "invalid", errors: ["email is not valid"] }, { status: 400 });
  assert.equal((await call("POST", "/ui/submissions", { type: "client", payload: {} })).body.status, "rejected");
  assert.equal((await call("POST", "/ui/submissions/2/retry", {})).status, 409);
});

test("bad input is refused without a stack trace", async (t) => {
  const { api } = await start(t);
  assert.equal((await api("POST", "/api/records", { ...person, email: "nope" })).status, 400);
  assert.equal((await api("POST", "/api/records", { ...person, type: "admin" })).status, 400);
  assert.equal((await api("POST", "/api/records/99/tasks", { tasks: [] })).status, 404);
  assert.deepEqual((await api("GET", "/api/nothing")).body, { error: "Not found" });
});
