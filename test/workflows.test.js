// Tests the committed workflow files themselves: the JavaScript inside their Code nodes,
// and rules every workflow has to follow (no secrets, retries on, errors reported).
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const folder = new URL("../n8n/workflows/", import.meta.url);
const workflows = readdirSync(folder).map((file) => JSON.parse(readFileSync(new URL(file, folder), "utf8")));
const workflow = (id) => workflows.find((w) => w.id === id);

// Runs one Code node the way n8n does: $input is the incoming item, $('Name') an earlier node.
function runCode(workflowId, nodeName, input, earlier = {}) {
  const { jsCode } = workflow(workflowId).nodes.find((node) => node.name === nodeName).parameters;
  const items = (json) => ({ first: () => ({ json }) });
  return new Function("$input", "$", jsCode)(items(input), (name) => items(earlier[name])).map((item) => item.json);
}

const client = { company: "Acme", contact_name: "Ann", email: "Ann@Acme.example", package: "website", language: "en" };
const hire = { full_name: "Bo", email: "bo@mail.example", role: "Dev", department: "engineering", start_date: "2026-06-15", work_mode: "remote", manager_name: "Lina" };
const checkClient = (body) => runCode("client-onboarding", "Validate form", { body })[0];
const checkHire = (body) => runCode("employee-onboarding", "Validate form", { body })[0];

test("valid forms pass and are normalised", () => {
  assert.equal(checkClient(client).valid, true);
  assert.equal(checkClient(client).data.email, "ann@acme.example");
  assert.equal(checkHire(hire).valid, true);
  assert.equal(checkHire(hire).data.language, "en");
});

test("invalid forms list every problem", () => {
  assert.equal(checkClient({}).errors.length, 4);
  assert.equal(checkClient(undefined).valid, false);
  assert.equal(checkClient({ ...client, company: { $ne: 1 } }).valid, false);
  assert.match(checkHire({ ...hire, start_date: "2026-02-31" }).errors[0], /start_date/);
  assert.match(checkHire({ ...hire, department: "constructor" }).errors[0], /department/);
});

test("form text cannot add header lines, hidden characters or extra recipients", () => {
  const { data } = checkClient({ ...client, contact_name: "Ann\r\nBcc: all@x.example\u202E", admin: true });
  assert.equal(data.contact_name, "Ann Bcc: all@x.example");
  assert.equal("admin" in data, false);
  assert.equal(checkClient({ ...client, email: "a@x.example,b@y.example" }).valid, false);
});

const clientRecord = { record: { id: 7, name: "Acme", language: "en", details: { contact_name: "Ann", package: "automation" } }, today: "2026-06-04" }; // a Thursday
const hireRecord = (details = {}, language = "en") => ({ record: { id: 8, name: "Bo", language, details: { ...hire, ...details } }, today: "2026-06-04" });
const isWeekend = (date) => [0, 6].includes(new Date(date).getUTCDay());

test("client tasks depend on the package and never fall on a weekend", () => {
  const [{ tasks }] = runCode("client-onboarding", "Build client tasks", {}, { "Create client record": clientRecord });
  assert.deepEqual(tasks.map((task) => task.key), ["contract", "invoice", "kickoff", "process", "access"]);
  assert.equal(tasks.find((task) => task.key === "invoice").due_date, "2026-06-08", "Saturday moves to Monday");
  assert.equal(tasks.some((task) => isWeekend(task.due_date)), false);
});

test("hire tasks count back from the start date but never start out overdue", () => {
  const build = (details) => runCode("employee-onboarding", "Build employee tasks", {}, { "Create employee record": hireRecord(details) })[0].tasks;
  const due = (tasks, key) => tasks.find((task) => task.key === key)?.due_date;
  assert.equal(due(build(), "accounts"), "2026-06-12");
  assert.equal(due(build({ start_date: "2026-06-22" }), "accounts"), "2026-06-19");
  assert.equal(due(build({ start_date: "2026-06-05" }), "contract"), "2026-06-04", "clamped to today");
  assert.equal(due(build({ work_mode: "office" }), "laptop"), undefined);
  assert.ok(due(build({ work_mode: "office" }), "desk"));
});

test("welcome drafts use the requested language", () => {
  const tasks = [{ key: "kickoff", due_date: "2026-06-09" }];
  const draft = runCode("client-onboarding", "Write welcome draft", {}, { "Create client record": clientRecord, "Build client tasks": { tasks } })[0];
  assert.match(draft.body, /Hi Ann,[\s\S]*2026-06-09/);
  const arabic = runCode("employee-onboarding", "Write welcome draft", {}, { "Create employee record": hireRecord({}, "ar") })[0];
  assert.match(arabic.body, /مرحباً Bo/);
});

test("reminders are one digest per owner, plus one escalation", () => {
  const task = (id, owner, days_late) => ({ id, owner, days_late, title: `T${id}`, record_name: "Acme" });
  const [result] = runCode("overdue-reminders", "Group by owner", { today: "2026-06-04", tasks: [task(1, "hr", 1), task(2, "it", 5), task(3, "hr", 2)] });
  assert.deepEqual(result.messages.map((m) => m.channel), ["#hr", "#it", "#team-leads"]);
  assert.match(result.messages[0].text, /T1 .*1 day late.*T3 .*2 days late/);
  assert.deepEqual(result.task_ids, [1, 2, 3]);
  assert.equal(runCode("overdue-reminders", "Group by owner", { today: "2026-06-04", tasks: [] })[0].any, false);
});

test("the error log copes with a failure that has no execution details", () => {
  const [entry] = runCode("onboarding-errors", "Shorten the error", { workflow: { name: "X" } });
  assert.deepEqual([entry.node, entry.message], ["Trigger", "Unknown error"]);
  const [full] = runCode("onboarding-errors", "Shorten the error", { workflow: { name: "X" }, execution: { id: 5, lastNodeExecuted: "Save", error: { message: "Try later", description: "Outage" } } });
  assert.deepEqual([full.message, full.execution_id], ["Outage | Try later", "5"]);
});

for (const { id, name, nodes, connections, settings } of workflows) {
  test(`"${name}" follows the workflow rules`, () => {
    const names = new Set(nodes.map((node) => node.name));
    assert.equal(names.size, nodes.length, "node names are unique");
    for (const [from, { main }] of Object.entries(connections)) {
      for (const { node } of main.flat()) assert.ok(names.has(from) && names.has(node), `${from} -> ${node}`);
    }
    for (const node of nodes) {
      if (node.type.endsWith(".httpRequest")) assert.ok(node.retryOnFail && node.maxTries >= 3, `${node.name} retries`);
      if (node.type.endsWith(".webhook")) assert.equal(node.parameters.authentication, "headerAuth", `${node.name} needs a token`);
      for (const credential of Object.values(node.credentials ?? {})) {
        assert.deepEqual(Object.keys(credential).sort(), ["id", "name"], "credentials are references only");
      }
    }
    if (id !== "onboarding-errors") assert.equal(settings.errorWorkflow, "onboarding-errors");
    assert.doesNotMatch(JSON.stringify(nodes), /xox[abp]-|ntn_|secret_|Bearer [\w-]{8}/, "no secrets");
  });
}
