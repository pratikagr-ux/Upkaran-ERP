# Upkaran WhatsApp agent

Follows up on **overdue payments** and **quiet customers** over WhatsApp, in Pratik's voice, from the same numbers the Upkaran app shows.

## How it decides (all in plain code — the AI cannot override it)
- Only customers in your Parties list with a valid Indian mobile number. Never cold numbers, never the owner, never suppliers.
- Payment reminders only for customers **past their credit period**; sales check-ins only for customers **quiet for 30+ days** who are **not** overdue.
- Business hours 10:00–18:00 IST, Mon–Sat. At most 10 new conversations a day (starting at 3 and growing by 1 a day), 4 an hour, 90–240 s apart (random).
- A customer is contacted about payment at most every 4 days, about sales every 21 days; after 3 unanswered payment reminders it stops and tells you to call.
- A customer who promises a date is left alone until that date. "Stop / mat bhejo" is honoured permanently.
- Any amount in a message must be one of that customer's real figures; no discounts, interest, legal words or links. Otherwise your own template is used instead.
- Disputes, "already paid", damage/rate/GST talk, or anything unclear → a fixed polite line to the customer ("hum check karke batate hain") and the full message to **you** on WhatsApp.
- From your own number you can send: `pause`, `resume`, `status`.
- 3 failed sends in a row pauses it automatically.

## Modes
- `MODE=shadow` (default): **never connects to WhatsApp.** Writes what it *would* send to `state/outbox.jsonl`. Run this for a week and read it.
- `MODE=live`: sends for real (needs the one-time QR scan). Uses an unofficial connection — WhatsApp may ban the number.
- `MODE=off`.

## Setup on the always-on computer
1. Install Node 20+. Copy the repo, then in this folder: `npm install` and `npm run build:core`.
2. `cp .env.example .env` and fill it in (OWNER_PHONE, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, optional ANTHROPIC_API_KEY). Keep `.env` on this computer only.
3. `npm start` — starts in shadow mode. Read `state/outbox.jsonl`.
4. When happy: set `MODE=live`, run `npm start`, scan the QR (WhatsApp → Linked devices).
5. After the app (`../src`) changes, run `npm run build:core` again so the agent uses the same logic.

## Check / preview
- `npm test` — 25 checks with pretend customers, pretend WhatsApp and a pretend AI.
- `node src/cli.mjs plan <backup.json>` — who would be contacted and the message. Read-only.

## Not built yet
- Writing the agent's follow-up notes back into the app's Follow-ups screen (they are kept in `state/state.json` and sent to you in the daily summary).
- Reading images/voice notes/PDFs sent by customers (text only).

## Status posts (product photo + caption)
In the app: WhatsApp Agent → **📸 Status posts**. Add a photo, write a caption, choose who may see it (only people in your ERP, filtered by role; or "everyone I can reach" — experimental), then **Approve & post**. The agent posts approved items one at a time, in business hours, within the daily cap (default 2) and a gap (default 30 min). In `shadow` mode they are only recorded as "Shadow: would post". Needs the `agent_posts` table (run `supabase/agent_tables.sql` again) and an agent restart. Uses the same unofficial linked-device connection as messaging: WhatsApp may restrict the number.
