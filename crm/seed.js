// Made-up starting data. Dates are relative to today, so there is always something overdue to chase.
const daysFrom = (day, n) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

export function seed(db) {
  if (db.state().records.length > 0) return;
  const today = db.today();
  const add = (record, tasks) => {
    const { record: { id } } = db.createRecord(record);
    db.addTasks(id, tasks.map(([key, title, owner, offset]) => ({ key, title, owner, due_date: daysFrom(today, offset) })));
    db.activateRecord(id);
  };
  add({ type: "client", email: "hello@saltandsaffron.example", name: "Salt & Saffron Catering", language: "en",
        details: { contact_name: "Maya Haddad", package: "website" } }, [
    ["contract", "Send contract for signature", "accounts", -6],
    ["invoice", "Issue first invoice", "finance", -2],
    ["kickoff", "Hold kickoff call", "accounts", 2]]);
  add({ type: "employee", email: "tomas.reyes@mail.example", name: "Tomás Reyes", language: "en",
        details: { role: "Support Specialist", department: "operations", start_date: daysFrom(today, 3), work_mode: "remote", manager_name: "Lina Farouk" } }, [
    ["contract", "Collect signed contract and ID", "hr", -4],
    ["laptop", "Ship laptop to home address", "it", -1],
    ["accounts", "Create email and app accounts", "it", 2]]);
}
