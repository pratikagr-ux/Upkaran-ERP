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
- `npm test` — 109 checks with pretend customers, pretend WhatsApp and a pretend AI.
- `node src/cli.mjs plan <backup.json>` — who would be contacted and the message. Read-only.

## Not built yet
- Writing the agent's follow-up notes back into the app's Follow-ups screen (they are kept in `state/state.json` and sent to you in the daily summary).
- Reading images/voice notes/PDFs sent by customers (text only).

## The follow-up calendar (review → approve each day → send)
In the app: WhatsApp Agent → **📅 Follow-up calendar**. The agent lays out the next **2 weeks** of messages — payment reminders and sales check-ins, mixed — and you approve **one day at a time**. **Nothing is sent on a day you have not approved.**
- **Payment reminders (by the age of the oldest unpaid bill, counted from its invoice date):** the first one when a bill becomes due (credit days, usually 30); then every 15 days; from 60 days weekly; from 90 days every 2 days (3 times a week). Never within 15 days of a payment they made. All these numbers are in Settings.
- **Sales check-ins:** *sales cycle* days (30) after the last purchase, then every *sales gap* days — never while that customer is overdue. A follow-up date you set holds the customer back until that date.
- **Last conversation:** before planning a message the agent looks at the chat. If you or the customer messaged in the last 3 days (including what you type yourself on the phone or with the ERP WhatsApp button), it waits; if their message is waiting for your answer (Needs you), nothing goes until you answer, press *Mark handled*, or 7 days pass. Each customer in the calendar shows the last few messages.
- **Wording:** the first reminder is your own ERP template; later ones rotate through polite variations (agent/src/variants.js) that get a little more direct as the bill ages — never the same text twice in a row.
- **Skip…** asks what next: move 1 / 2 / 3 / 4 weeks, a date of your choice, stop (for payment or sales separately), or just this day. Stopped customers, wrong numbers and "no reply to 6 reminders — call them" are listed under **⏸ On hold** with **Resume**.
- **Scheduled WhatsApp:** when you set a follow-up date (party page or Sales follow-up) with **📲 Send a WhatsApp automatically on this date**, it is placed on exactly that day (or the next working day if that one is full or a day off), with your own words if you typed them.
- **Daily volume** ramps from *start* (10) by *step* (3) a day up to the *max* (30); a day that is full pushes the rest to the next day. Every *Nth* message of a day is a sales check-in.
- **Always current:** before each message the agent re-reads the ERP. A payment, a sale or a new follow-up date moves people between days by itself, and the figures (amounts, "days overdue") are worked out for the day the message goes out. Someone taken off a day shows why ("paid in full", "moved to 14 Dec", "follow-up set for …").
- Per message: **Skip** (the next one moves up), **Edit**, **Undo skip**. If you edited a message and the figures change, it is held for you ("Needs your look"). A customer who joins an already-approved day is approved too (setting; set 0 to approve each one yourself). **Withdraw approval** stops a day.
- **Promise day:** when a customer names a date ("friday ko kar dunga"), they hear nothing until then; on that day they get a gentle "aapne aaj ki baat kahi thi" (unless they paid). The day after, the promise is recorded as kept (any payment since) or broken; broken promises show on the customer in the calendar.
- **Good payers** (half or more of their bills in the last year cleared within credit + 10 days, at least 3, and nothing open beyond credit + 30): first reminder a week later and gaps 1.5× longer. Marked "good payer: gentler pace". Setting.
- **Monthly statement:** from the 1st (until the 10th) everyone with a balance gets their hisaab once — total and the unpaid bills, "PDF chahiye to *bill* likh dijiye". It takes the place of that customer's reminder, so nobody gets two in a row. Setting. Starts from the month after it was switched on.
- **📞 Call list:** customers with no reply to several reminders, or a broken promise in the last 60 days, grouped by city with a Call button and what they owe.
- Switching shadow → live clears all approvals. Needs the `agent_plan` / `agent_plan_actions` tables (`supabase/agent_tables.sql`).

## Customer replies handled automatically
- "QR bhejo / scanner / UPI" → your QR code photo. "account number / bank / IFSC" → your account details. "kisme karna hai / kahan karna hai" → both. Save them in WhatsApp Agent → Settings → **Payment details**. If nothing is saved, you are told and the customer gets a polite "thodi der mein bhejte hain".
- "bill bhejiye / hisab / statement" → a PDF of every unpaid bill (date, items, amount, paid, pending, days) and the total.
- "ye mera nahi hai / maine nahi mangaya / wrong number" → a polite line, reminders to that party stop, and you are asked to fix the phone number (customers with similar names are listed). Changing the number in the ERP, or Resume, clears it.
- **Thank-you:** when a payment is recorded in the ERP (dated within the last 3 days), the customer gets "₹X ka payment mil gaya hai, ab baaki ₹Y" about 20 minutes later (in reply hours; at most one a day; does not use up the daily limit). Setting.
- **"paid / kar diya / bhej diya" or a payment screenshot:** if a payment from them was recorded in the last 5 days and not yet confirmed, it is confirmed to them with the new balance — nothing for you to do. Otherwise it comes to you with the bank credits of the last 7 days that are not linked to any customer (names matching the narration first).
- Any other photo / PDF / voice note from a customer goes to you.
- **Your alerts** ("Needs you", wrong numbers, screenshots, the evening summary) go to the number in Settings → **Send my alerts to** — your own WhatsApp. You can send *pause*, *resume* or *status* from it. Empty = the agent's own number (WhatsApp "message yourself").
- These work together with the other rules ("friday ko kar dunga, QR bhej do" → promise noted + QR sent). The keywords are editable under Reply rules.

## Test customers
Mark a party with `test: true` (e.g. the dummy "Pratik"). No hours, days, gaps or limits apply to them and they never appear in the calendar; the app shows a 🧪 card with **Send now** and **Reset test customer** so you can build any case in the ERP and try it at once. Opt-out and pause still apply.

## Status posts (product photo + caption)
In the app: WhatsApp Agent → **📸 Status posts**. Add a photo, write a caption, choose who may see it (only people in your ERP, filtered by role; or "everyone I can reach" — experimental), then **Approve & post** (once) or **Add to daily set** (repeats on the days you tick, from a time you choose — approved once, posted every one of those days). The daily set can be paused, resumed, edited or removed. The agent posts one at a time, at any hour (setting), within the daily cap (default 10) and a gap (default 30 min); a daily post that fails waits for its next day rather than retrying. In `shadow` mode they are only recorded as "Shadow: would post". Needs the `agent_posts` table and its daily-set columns (run `supabase/agent_tables.sql` again). Uses the same unofficial linked-device connection as messaging: WhatsApp may restrict the number.
