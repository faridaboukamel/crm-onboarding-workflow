// Prints the four credentials the workflows refer to by ID. n8n encrypts them on import.
const env = process.env;
const bearer = (id, name, token) => ({ id, name, type: "httpBearerAuth", data: { token: token || "not-configured" } });

console.log(JSON.stringify([
  { id: "webhook-token", name: "Webhook token", type: "httpHeaderAuth", data: { name: "X-Webhook-Token", value: env.WEBHOOK_TOKEN } },
  bearer("crm-api-token", "CRM API token", env.CRM_API_TOKEN),
  bearer("slack-bot-token", "Slack bot token", env.SLACK_BOT_TOKEN),
  bearer("notion-token", "Notion token", env.NOTION_TOKEN),
]));
