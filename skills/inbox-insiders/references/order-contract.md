# Order contract

Input: campaign slug, sender name, brand name, website URL, mailbox quantity, and locally configured Inbox Insiders and Instantly credentials.

Output:

```json
{
  "status": "complete",
  "inbox_insiders_run_id": "<RUN_ID>",
  "order_id": "<ORDER_ID>",
  "quantity": 9,
  "provider": "instantly",
  "sender_name": "Example Sender",
  "domains": ["example-mail-1.invalid"],
  "mailboxes": ["sender@example-mail-1.invalid"],
  "instantly_upload_status": "complete"
}
```

Never store mailbox passwords in Convex, campaign metadata, a local export, logs, or command output. When existing mailboxes must be connected, stream the authenticated Inbox Insiders credential export directly into Instantly account creation and discard it after verification.

Existing infrastructure is checked before any quote. First list Instantly accounts and reuse matching sending domains. Inboxes from any other provider are adopted with `campaign:infra -- adopt` and need no Inbox Insiders order. If the Inbox Insiders mailboxes are not there, recover the real provider order, export its credentials in memory, create only the missing Instantly accounts, and verify all addresses. This connection changes no billing and sends no campaign email. The agent owns it; the user supplies only an unavoidable provider login or authorization.

The completed order output proves provisioning only. Warmup is a separate Instantly action. Read the ordered mailbox set, ask for explicit warmup activation approval when any are paused, enable only those addresses, and verify the resulting active status before recording a warmup start.
