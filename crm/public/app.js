// Dashboard. Everything from the server is added with textContent, never as HTML,
// so form text cannot become markup.
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function el(tag, props = {}, ...children) {
  const { dataset, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, dataset);
  node.append(...children.filter((child) => child != null && child !== false));
  return node;
}
const view = (name) => $(`[data-view="${name}"]`);
const empty = (text) => el("p", { className: "empty", textContent: text });
const fill = (name, nodes, emptyText) => view(name).replaceChildren(...(nodes.length ? nodes : [empty(emptyText)]));
const time = (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const day = (date) => new Date(`${date}T00:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });
const daysLate = (task) => Math.round((Date.parse(state.today) - Date.parse(task.due_date)) / 86_400_000);
const isOverdue = (task) => !task.done_at && task.due_date < state.today;

let state;
let lastJson = "";

async function post(path, body = {}) {
  const reply = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const result = await reply.json();
  if (!reply.ok) throw new Error(result.error ?? "Something went wrong");
  return result;
}

let toastTimer;
function toast(text) {
  $("#toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("#toast").textContent = ""; }, 5000);
}

// Runs an action with its button disabled, then refreshes the page data.
async function act(button, work) {
  button.disabled = true;
  try { await work(); } catch (error) { toast(error.message); }
  button.disabled = false;
  await refresh(true);
}

function table(headings, rows) {
  return el("div", { className: "scroll" }, el("table", {},
    el("thead", {}, el("tr", {}, ...headings.map((h) => el("th", { textContent: h, scope: "col" })))),
    el("tbody", {}, ...rows.map((cells) => el("tr", {}, ...cells.map((cell) => el("td", {}, cell ?? "")))))));
}
const badge = (text, tone = "") => el("span", { className: `badge ${tone}`, textContent: text });

function renderOverview() {
  const open = state.tasks.filter((task) => !task.done_at);
  const overdue = open.filter(isOverdue);
  const stats = [
    ["Clients", state.records.filter((r) => r.type === "client").length],
    ["Hires", state.records.filter((r) => r.type === "employee").length],
    ["Open tasks", open.length],
    ["Overdue", overdue.length],
    ["Waiting for approval", state.drafts.filter((d) => d.status === "pending").length],
  ];
  view("stats").replaceChildren(...stats.map(([label, value]) =>
    el("div", { className: label === "Overdue" && value ? "late" : "" }, el("dt", { textContent: label }), el("dd", { textContent: value }))));
  const nameOf = Object.fromEntries(state.records.map((r) => [r.id, r.name]));
  fill("overdue", overdue.length ? [table(["Task", "For", "Owner", "Late by", "Reminded"], overdue.map((task) => [
    task.title, nameOf[task.record_id], task.owner,
    badge(`${daysLate(task)} ${daysLate(task) === 1 ? "day" : "days"}`, "bad"),
    task.reminders ? `${task.reminders}×` : "Not yet"]))] : [], "Nothing is overdue.");
}

function renderRecords() {
  fill("records", state.records.map((record) => {
    const tasks = state.tasks.filter((task) => task.record_id === record.id);
    const done = tasks.filter((task) => task.done_at).length;
    const summary = record.type === "client"
      ? `${record.details.contact_name} · ${record.details.package}`
      : `${record.details.role} · starts ${day(record.details.start_date)}`;
    return el("article", { className: "card" },
      el("div", { className: "title" }, el("h2", { textContent: record.name, dir: "auto" }),
        badge(record.type === "client" ? "Client" : "Hire", record.type)),
      el("p", { className: "muted", textContent: `${summary} · ${record.email}`, dir: "auto" }),
      record.status === "setting_up" && el("p", {}, badge("Setup not finished", "bad")),
      el("progress", { max: tasks.length || 1, value: done, ariaLabel: `${done} of ${tasks.length} tasks done` }),
      el("ul", { className: "tasks" }, ...tasks.map((task) => {
        const box = el("input", { type: "checkbox", checked: !!task.done_at });
        box.addEventListener("change", () => act(box, () => post(`/ui/tasks/${task.id}`, { done: box.checked })));
        return el("li", {}, el("label", {}, box, el("span", { textContent: task.title })),
          el("small", { className: isOverdue(task) ? "late" : "", textContent: `${task.owner} · ${day(task.due_date)}` }));
      })));
  }), "No records yet.");
}

function renderDrafts(force) {
  // Unsaved edits survive a refresh: background updates wait, and forced ones reuse the edited card.
  const edited = new Map($$("[data-dirty]", view("drafts")).map((card) => [Number(card.dataset.id), card]));
  if (edited.size && !force) return;
  fill("drafts", state.drafts.map((draft) => {
    if (draft.status === "pending" && edited.has(draft.id)) return edited.get(draft.id);
    const dir = draft.language === "ar" ? "rtl" : "ltr";
    const pending = draft.status === "pending";
    const head = el("div", { className: "title" }, el("h2", { textContent: draft.record_name, dir: "auto" }),
      badge({ pending: "Waiting", approved: "Approved", rejected: "Rejected" }[draft.status], { pending: "wait", approved: "good" }[draft.status]));
    const to = el("p", { className: "muted", textContent: `To ${draft.recipient}` });
    if (!pending) return el("article", { className: "card decided" }, head, to, el("p", { textContent: draft.subject, dir }));

    const subject = el("input", { value: draft.subject, dir, maxLength: 300 });
    const body = el("textarea", { value: draft.body, dir, rows: 13, maxLength: 5000 });
    const card = el("article", { className: "card", dataset: { id: draft.id } }, head, to,
      el("label", {}, "Subject", subject), el("label", {}, "Message", body));
    card.addEventListener("input", () => { card.dataset.dirty = "1"; });
    const saveEdits = () => card.dataset.dirty && post(`/ui/drafts/${draft.id}/edit`, { subject: subject.value, body: body.value });
    const button = (text, className, work) => {
      const node = el("button", { textContent: text, className });
      node.addEventListener("click", () => act(node, async () => { await work(); delete card.dataset.dirty; }));
      return node;
    };
    card.append(el("div", { className: "actions" },
      button("Approve and send", "primary", async () => { await saveEdits(); await post(`/ui/drafts/${draft.id}/approve`); toast("Approved. The email is in the outbox."); }),
      button("Save changes", "", async () => { await saveEdits(); toast("Saved."); }),
      button("Reject", "quiet", () => post(`/ui/drafts/${draft.id}/reject`))));
    return card;
  }), "No drafts yet. Start an onboarding to create one.");
}

function renderActivity() {
  fill("notifications", state.notifications.map((n) => el("article", { className: "message" },
    el("div", { className: "title" }, el("strong", { textContent: n.channel }), el("small", { textContent: time(n.created_at) })),
    el("p", { textContent: n.text, dir: "auto" }))), "No messages yet.");
  fill("outbox", state.outbox.map((mail) => el("details", { className: "message" },
    el("summary", {}, el("strong", { textContent: mail.subject, dir: "auto" }), el("small", { textContent: ` to ${mail.recipient}` })),
    el("pre", { textContent: mail.body, dir: "auto" }))), "Nothing sent yet.");
}

function renderProblems() {
  const tone = { done: "good", failed: "bad", rejected: "wait" };
  fill("submissions", state.submissions.length ? [table(["Form", "Name", "Result", "Attempts", ""], state.submissions.map((s) => {
    const retry = el("button", { textContent: "Retry" });
    retry.addEventListener("click", () => act(retry, async () => toast(describe(await post(`/ui/submissions/${s.id}/retry`)))));
    return [s.type, String(s.payload.company ?? s.payload.full_name ?? ""), badge(s.status, tone[s.status]), s.attempts, s.status === "failed" ? retry : ""];
  }))] : [], "No submissions yet.");
  fill("errors", state.errors.length ? [table(["When", "Workflow", "Step", "Error"], state.errors.map((e) => [time(e.created_at), e.workflow, e.node, e.message]))] : [], "No errors logged.");
  $("#outage").hidden = !state.demoMode;
}

function describe({ status, response }) {
  if (status === "done") return `Done: record created with ${response.tasks} tasks. The welcome email is waiting for approval.`;
  if (status === "duplicate") return "Already onboarded with this email. Nothing was created twice.";
  if (status === "rejected") return `Please fix: ${response.errors?.join(", ") ?? "the form"}.`;
  return "The workflow failed. The submission is saved under Problems, where you can retry it.";
}

async function refresh(force = false) {
  const text = await fetch("/ui/state").then((reply) => reply.text()).catch(() => null);
  if (!text || (text === lastJson && !force)) return;
  lastJson = text;
  state = JSON.parse(text);
  renderOverview(); renderRecords(); renderDrafts(force); renderActivity(); renderProblems();
  for (const [name, count] of [
    ["approvals", state.drafts.filter((d) => d.status === "pending").length],
    ["problems", state.submissions.filter((s) => s.status === "failed").length]]) {
    $(`[data-count="${name}"]`).textContent = count || "";
  }
}

// The first Monday at least two weeks from now.
function sampleStartDate() {
  const date = new Date(Date.now() + 14 * 86_400_000);
  date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7));
  return date.toISOString().slice(0, 10);
}
const SAMPLES = {
  client: () => ({ company: "Blue Dune Travel", contact_name: "Omar Said", email: "omar@bluedune.example", package: "automation", language: "ar", notes: "Prefers calls after 2 pm." }),
  employee: () => ({ full_name: "Nadia Rahman", email: "nadia.rahman@mail.example", role: "Backend Developer", manager_name: "Lina Farouk", department: "engineering", start_date: sampleStartDate(), work_mode: "remote", language: "en" }),
};
for (const form of $$("form")) {
  $("[data-sample]", form).addEventListener("click", () => {
    for (const [name, value] of Object.entries(SAMPLES[form.dataset.type]())) form.elements[name].value = value;
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    $("output", form).textContent = "Working…";
    act(event.submitter, async () => {
      try {
        const result = await post("/ui/submissions", { type: form.dataset.type, payload: Object.fromEntries(new FormData(form)) });
        $("output", form).textContent = describe(result);
        if (result.status === "done") form.reset();
      } catch (error) { $("output", form).textContent = error.message; }
    });
  });
}
$("#run-reminders").addEventListener("click", (event) => act(event.target, async () => {
  const { tasks, messages } = await post("/ui/run-reminders");
  toast(tasks ? `${tasks} tasks chased in ${messages} messages.` : "Everything overdue was already chased today.");
}));
$("#outage").addEventListener("click", (event) => act(event.target, async () => {
  await post("/ui/demo/outage", { failures: 3 });
  toast("The next 3 CRM calls will fail. Submit a form to see the retries run out.");
}));

function showSection() {
  const current = $$("main > section").find((s) => `#${s.id}` === location.hash) ?? $("#overview");
  for (const section of $$("main > section")) section.hidden = section !== current;
  for (const link of $$("nav a")) link.ariaCurrent = link.hash === `#${current.id}` ? "page" : null;
}
addEventListener("hashchange", showSection);
showSection();
await refresh();
setInterval(() => refresh(), 4000);
