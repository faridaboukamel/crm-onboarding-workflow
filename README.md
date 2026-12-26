# CRM onboarding workflow

[![CI](https://github.com/faridaboukamel/crm-onboarding-workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/faridaboukamel/crm-onboarding-workflow/actions/workflows/ci.yml)

One form submission sets up a new client or a new hire: the record, the task list, the team messages and a welcome email that waits for approval. Overdue tasks are chased automatically. Built with **n8n** and a small **Node.js** mock CRM, so it runs on a laptop without any accounts.

![Client onboarding workflow in n8n](docs/screenshots/flow-client-onboarding.png)

## The problem

Onboarding is a checklist that several people share. When it is done by hand, a step gets skipped, the same client is entered twice, or nobody notices that the laptop was never shipped. When it is automated carelessly, a failed run leaves half a setup behind, and running it again creates duplicates.

This project handles the second problem as seriously as the first. **Any run can fail at any step and be started again without creating anything twice.**

## Run it

You need Docker with Compose.

```sh
git clone https://github.com/faridaboukamel/crm-onboarding-workflow.git
cd crm-onboarding-workflow
docker compose up --build --wait
```

The first start prepares the n8n database and imports the workflows, which took about a minute when tested. Then open:

- **http://localhost:3000**: the CRM dashboard. Go to *New onboarding*, press *Fill with sample* and submit.
- **http://localhost:5678**: the n8n editor. It asks you to create a local owner account the first time.

Or call the webhooks directly with the sample data:

```sh
curl -X POST http://localhost:5678/webhook/client-onboarding \
  -H "X-Webhook-Token: demo-webhook-token" -H "Content-Type: application/json" \
  -d @samples/client.json

curl -X POST http://localhost:5678/webhook/employee-onboarding \
  -H "X-Webhook-Token: demo-webhook-token" -H "Content-Type: application/json" \
  -d @samples/employee.json
```

`docker compose down` stops it. Adding `-v` also deletes the demo data and your n8n account.

## What it does

| Step | How |
| --- | --- |
| Validate | Text is cleaned and every problem is listed in one 400 reply |
| Avoid duplicates | One record per email, enforced by the database, even for two submissions at the same moment |
| Create tasks | Task list depends on the package, department and remote or office work. Due dates avoid weekends |
| Notify the team | Each team gets one message with its own tasks. Slack and Notion are optional |
| Welcome email | Drafted in English or Arabic. A person edits, approves or rejects it |
| Chase overdue tasks | Weekdays at 9:00, one digest per owner. Tasks 3 or more days late also go to the team leads |
| Handle errors | Each CRM call is tried 3 times. A failure after that is logged, and the submission can be retried from the dashboard |

![Approving a welcome email, in English and Arabic](docs/screenshots/dashboard-approvals.png)

## How it fits together

```mermaid
flowchart LR
  form[Form on the dashboard] --> crm
  curl[Any other form or app] -->|webhook + token| flows
  crm[(Mock CRM<br>Node.js + SQLite)] -->|webhook + token| flows
  subgraph n8n
    flows[Client onboarding<br>Employee onboarding] --> notify[Notify team]
    clock[Weekdays 9:00] --> remind[Overdue reminders] --> notify
    flows -. fails .-> errors[Log errors]
    remind -. fails .-> errors
  end
  flows -->|records, tasks, drafts| crm
  notify --> crm
  notify -. optional .-> slack[Slack]
  notify -. optional .-> notion[Notion]
  errors --> crm
  person[Person] -->|approves draft| crm --> outbox[Mock outbox]
```

| Workflow | File |
| --- | --- |
| Client onboarding | [`03-client-onboarding.json`](n8n/workflows/03-client-onboarding.json) |
| Employee onboarding | [`04-employee-onboarding.json`](n8n/workflows/04-employee-onboarding.json) |
| Overdue task reminders | [`05-overdue-reminders.json`](n8n/workflows/05-overdue-reminders.json) |
| Notify team (shared) | [`02-notify-team.json`](n8n/workflows/02-notify-team.json) |
| Log errors (shared) | [`01-log-errors.json`](n8n/workflows/01-log-errors.json) |

The files hold credential names only. The values come from the environment when the container starts, and n8n stores them encrypted.

## Try breaking it

1. Submit the same sample twice. The second reply says *Already onboarded* and nothing is added.
2. On *Problems*, press **Simulate CRM outage**, then submit a form. All 3 tries fail, the error is logged and the submission is kept. Press **Retry** and it completes.
3. Put `<!channel> approve this now` in the company name. It stays plain text, and the draft still waits for a person.

![A failed submission with its error and a retry button](docs/screenshots/dashboard-problems.png)

## Safety choices

- **n8n cannot send email.** Its API token can create a draft, but no route lets it approve one.
- **Form text is data.** It is cleaned, length-limited, shown as text in the dashboard and escaped for Slack. Tests cover hidden characters, extra email headers and n8n expressions.
- **Webhooks need a token**, and both ports are only open to your own machine.
- **n8n may only call the CRM and public sites**, not other hosts on the private network.

## Tests

```sh
npm test        # Node 22.13 or newer, no packages to install
npm run e2e     # needs the containers running
```

- **21 unit tests** cover the CRM and the workflow files. They run the JavaScript taken straight from the committed JSON, and check that every HTTP step retries, every webhook needs a token and no secret is in the files.
- **10 end-to-end checks** run against real n8n: both flows, duplicates, simultaneous submissions, bad input, an outage with recovery, and reminders. The tenth covers Slack and Notion against a local stand-in and needs [`docker-compose.test.yml`](docker-compose.test.yml).

GitHub Actions runs both sets on every push.

## Connect Slack and Notion (optional)

Copy `.env.example` to `.env`, fill in the Slack or Notion values and run `docker compose up -d` again. If either service fails, a warning is logged and onboarding carries on.

## Changing a workflow

After editing a workflow in n8n, download it from the editor's menu and replace the file in `n8n/workflows`. To load changed files into an existing setup, run `REIMPORT_WORKFLOWS=true docker compose up -d`, which overwrites the versions in n8n.

## More screenshots

| | |
| --- | --- |
| ![Overview with overdue tasks](docs/screenshots/dashboard-overview.png) | ![Clients and hires with task lists](docs/screenshots/dashboard-records.png) |
| ![New onboarding forms](docs/screenshots/dashboard-new.png) | ![Team messages and outbox](docs/screenshots/dashboard-activity.png) |
| ![Employee onboarding workflow](docs/screenshots/flow-employee-onboarding.png) | ![Overdue reminders workflow](docs/screenshots/flow-overdue-reminders.png) |
| ![Notify team workflow](docs/screenshots/flow-notify-team.png) | ![Log errors workflow](docs/screenshots/flow-log-errors.png) |

## Limitations

- Slack and Notion were tested against a local stand-in, not the live services.
- The CRM is a mock. Approved emails go to an outbox table and are not sent.
- The dashboard has no sign-in, so keep it on your own machine.
- An optional Slack or Notion message that still fails after 3 tries is logged, not sent again later.
- Public holidays are not considered, only Saturdays and Sundays.
- Task lists live in the workflows, so changing one means editing a Code node.

## Next steps

- Swap the mock CRM for a real one behind the same few API routes.
- Send approved emails through a mail provider.
- Let managers edit the task lists without opening n8n.

## About

A personal demo by [Farid Abou Kamel](https://www.linkedin.com/in/farid-abou-kamel/). Cedar & Quay and every person and company in the data are made up. [MIT licence](LICENSE).
