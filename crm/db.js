// All database access for the mock CRM. Every write n8n makes is idempotent:
// a UNIQUE key decides what "the same thing" means, so a retry can never double up.
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('client','employee')),
  email TEXT NOT NULL, name TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en',
  details TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'setting_up' CHECK (status IN ('setting_up','active')),
  created_at TEXT NOT NULL, UNIQUE (type, email));
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, record_id INTEGER NOT NULL REFERENCES records(id),
  key TEXT NOT NULL, title TEXT NOT NULL, owner TEXT NOT NULL, due_date TEXT NOT NULL,
  done_at TEXT, UNIQUE (record_id, key));
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY, record_id INTEGER NOT NULL UNIQUE REFERENCES records(id),
  subject TEXT NOT NULL, body TEXT NOT NULL, language TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at TEXT);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY, draft_id INTEGER NOT NULL UNIQUE REFERENCES drafts(id),
  recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, channel TEXT NOT NULL,
  text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reminders (
  task_id INTEGER NOT NULL REFERENCES tasks(id), day TEXT NOT NULL, PRIMARY KEY (task_id, day));
CREATE TABLE IF NOT EXISTS errors (
  id INTEGER PRIMARY KEY, workflow TEXT NOT NULL, node TEXT NOT NULL, message TEXT NOT NULL,
  execution_id TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending', attempts INTEGER NOT NULL DEFAULT 0,
  response TEXT, created_at TEXT NOT NULL);
`;

const now = () => new Date().toISOString();
const parseRecord = (row) => row && { ...row, details: JSON.parse(row.details) };

export function openDb(path = ":memory:", timeZone = "Asia/Dubai") {
  const sql = new DatabaseSync(path);
  sql.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  sql.exec(SCHEMA);
  // A crash mid-send leaves the outcome unknown. Retrying is safe, so offer it.
  sql.exec("UPDATE submissions SET status = 'failed' WHERE status = 'sending'");

  const get = (query, ...args) => sql.prepare(query).get(...args);
  const all = (query, ...args) => sql.prepare(query).all(...args);
  const run = (query, ...args) => sql.prepare(query).run(...args);

  function transaction(work) {
    sql.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      sql.exec("COMMIT");
      return result;
    } catch (error) {
      sql.exec("ROLLBACK");
      throw error;
    }
  }

  const db = {
    close: () => sql.close(),
    transaction,
    // en-CA formats as YYYY-MM-DD, which sorts and compares correctly as text.
    today: () => new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date()),

    // --- used by n8n ---
    createRecord({ type, email, name, language, details }) {
      const { changes } = run(
        `INSERT INTO records (type, email, name, language, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (type, email) DO NOTHING`,
        type, email.trim().toLowerCase(), name, language, JSON.stringify(details ?? {}), now());
      const record = parseRecord(
        get("SELECT * FROM records WHERE type = ? AND email = ?", type, email.trim().toLowerCase()));
      return { record, created: changes === 1 };
    },
    getRecord: (id) => parseRecord(get("SELECT * FROM records WHERE id = ?", id)),
    activateRecord: (id) => run("UPDATE records SET status = 'active' WHERE id = ?", id).changes === 1,
    addTasks: (recordId, tasks) => transaction(() =>
      tasks.reduce((added, t) => added + Number(run(
        `INSERT INTO tasks (record_id, key, title, owner, due_date) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (record_id, key) DO NOTHING`,
        recordId, t.key, t.title, t.owner, t.due_date).changes), 0)),
    addDraft: (recordId, { subject, body, language }) => run(
      `INSERT INTO drafts (record_id, subject, body, language) VALUES (?, ?, ?, ?)
       ON CONFLICT (record_id) DO NOTHING`, recordId, subject, body, language).changes === 1,
    addNotification: ({ key, channel, text }) => run(
      `INSERT INTO notifications (key, channel, text, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO NOTHING`, key, channel, text, now()).changes === 1,
    overdueTasks: (day) => all(
      `SELECT t.id, t.title, t.owner, t.due_date, r.name AS record_name, r.type AS record_type,
              CAST(julianday(?) - julianday(t.due_date) AS INTEGER) AS days_late
       FROM tasks t JOIN records r ON r.id = t.record_id
       WHERE t.done_at IS NULL AND t.due_date < ?
         AND NOT EXISTS (SELECT 1 FROM reminders m WHERE m.task_id = t.id AND m.day = ?)
       ORDER BY t.due_date, t.id`, day, day, day),
    markReminded: (taskIds, day) => transaction(() =>
      taskIds.reduce((n, id) => n + Number(run(
        "INSERT INTO reminders (task_id, day) VALUES (?, ?) ON CONFLICT DO NOTHING", id, day).changes), 0)),
    logError: ({ workflow, node, message, execution_id }) => run(
      "INSERT INTO errors (workflow, node, message, execution_id, created_at) VALUES (?, ?, ?, ?, ?)",
      workflow, node, message, execution_id ?? null, now()),

    // --- used by the dashboard ---
    editDraft: (id, { subject, body }) => run(
      "UPDATE drafts SET subject = ?, body = ? WHERE id = ? AND status = 'pending'",
      subject, body, id).changes === 1,
    decideDraft: (id, decision) => transaction(() => {
      // The status check and the outbox insert share a transaction, so a double click sends once.
      const { changes } = run(
        "UPDATE drafts SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
        decision, now(), id);
      if (changes === 1 && decision === "approved") {
        run(`INSERT INTO outbox (draft_id, recipient, subject, body, created_at)
             SELECT d.id, r.email, d.subject, d.body, ? FROM drafts d
             JOIN records r ON r.id = d.record_id WHERE d.id = ?`, now(), id);
      }
      return changes === 1;
    }),
    setTaskDone: (id, done) =>
      run("UPDATE tasks SET done_at = ? WHERE id = ?", done ? now() : null, id).changes === 1,
    addSubmission: (type, payload) => Number(run(
      "INSERT INTO submissions (type, payload, created_at) VALUES (?, ?, ?)",
      type, JSON.stringify(payload), now()).lastInsertRowid),
    claimSubmission(id) {
      const { changes } = run(
        "UPDATE submissions SET status = 'sending' WHERE id = ? AND status = 'failed'", id);
      return changes === 1 ? db.getSubmission(id) : null;
    },
    getSubmission(id) {
      const row = get("SELECT * FROM submissions WHERE id = ?", id);
      return row && { ...row, payload: JSON.parse(row.payload), response: JSON.parse(row.response ?? "null") };
    },
    finishSubmission: (id, status, response) => run(
      "UPDATE submissions SET status = ?, response = ?, attempts = attempts + 1 WHERE id = ?",
      status, JSON.stringify(response), id),
    state: () => ({
      today: db.today(),
      records: all("SELECT * FROM records ORDER BY id DESC").map(parseRecord),
      tasks: all(`SELECT t.*, (SELECT COUNT(*) FROM reminders m WHERE m.task_id = t.id) AS reminders
                  FROM tasks t ORDER BY t.due_date, t.id`),
      drafts: all(`SELECT d.*, r.name AS record_name, r.type AS record_type, r.email AS recipient
                   FROM drafts d JOIN records r ON r.id = d.record_id ORDER BY d.id DESC`),
      outbox: all("SELECT * FROM outbox ORDER BY id DESC"),
      notifications: all("SELECT * FROM notifications ORDER BY id DESC LIMIT 100"),
      errors: all("SELECT * FROM errors ORDER BY id DESC LIMIT 100"),
      submissions: all("SELECT id FROM submissions ORDER BY id DESC LIMIT 50").map((s) => db.getSubmission(s.id)),
    }),
  };
  return db;
}
