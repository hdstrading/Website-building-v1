# Setting up HR‑Maxxie & "Talk to HR" — step by step

This guide is written for a non‑technical admin. It shows where to put the
secret key that turns on the HR chatbot, and (optionally) how to let HR reply by
email. You do this **on the server (VPS)**, in a file called `server/.env`.

> "Talk to HR" (employee ↔ HR messaging) works **without** any of this. The steps
> below are only to (1) switch on Maxxie's AI answers and (2) allow email replies.

---

## What you'll need
1. An **Anthropic API key** — from <https://console.anthropic.com> → *API Keys* →
   *Create Key*. It looks like `sk-ant-...`. (Billing is per use; this bot is cheap.)
2. **SSH access** to the server (the same login you use to deploy), or your host's
   file manager. Ask whoever set up the VPS if you're unsure.

---

## Step 1 — Open a terminal to the server
On Windows use **PowerShell** or **PuTTY**; on Mac use **Terminal**. Then:

```bash
ssh youruser@your-server-ip
cd ~/website-building-v1          # the folder where you run "docker compose"
```

(If your folder has a different name, `ls` to find it — it's the one that
contains `docker-compose.yml`.)

## Step 2 — Open (or create) the settings file `server/.env`
Check if it exists:

```bash
ls server/.env
```

- **If it says "No such file":** create it from the template —
  ```bash
  cp server/.env.example server/.env
  ```
- Now open it in the simple editor **nano**:
  ```bash
  nano server/.env
  ```

You're now editing the file. Arrow keys move the cursor. (Mouse won't work.)

## Step 3 — Add the Maxxie key
Scroll to the bottom and add these lines (or find the commented `# HR_ASSISTANT_...`
lines and remove the `#` in front, then fill in the value):

```
HR_ASSISTANT_API_KEY=sk-ant-REPLACE-WITH-YOUR-REAL-KEY
# Optional — cheaper model for this FAQ bot (recommended to start):
HR_ASSISTANT_MODEL=claude-haiku-5-5
# Where Maxxie tells people to go for legal/termination matters:
HR_CONTACT_EMAIL=payroll.hdstradingopc@gmail.com
```

Important: **no spaces** around the `=`, and **no quotes** around the key.

Save and close nano: press **Ctrl+O** then **Enter** (save), then **Ctrl+X** (exit).

## Step 4 — Rebuild and restart
```bash
docker compose up -d --build
```

Wait for it to finish. That's it — open the employee portal → **🤖 Ask HR‑Maxxie**
and ask a question (e.g. "magkano net pay ko last cutoff?"). If it answers, you're done.

> If the tab says *"HR‑Maxxie is not enabled"*, the key line is missing or mistyped.
> Re‑open `server/.env` (Step 2), check the `HR_ASSISTANT_API_KEY` line, save, rebuild.

---

## Optional — let HR **reply by email**
This emails HR whenever an employee messages them, and lets HR answer **from their
inbox** (the reply shows up in the employee's chat). It needs email set up.

### A) Outgoing email (SMTP) — if not already configured
In `server/.env` fill in your email provider. For a **Gmail** HR mailbox:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=payroll.hdstradingopc@gmail.com
SMTP_PASS=your-16-char-app-password
SMTP_FROM=HDS HR <payroll.hdstradingopc@gmail.com>
```

### B) Incoming email (IMAP) — so replies post back to the app

```
IMAP_HOST=imap.gmail.com
IMAP_PORT=993
IMAP_SECURE=true
IMAP_USER=payroll.hdstradingopc@gmail.com
IMAP_PASS=your-16-char-app-password
```

### Getting a Gmail **App Password** (needed for SMTP_PASS / IMAP_PASS)
A normal Gmail password won't work. Do this once:
1. The Gmail account must have **2‑Step Verification ON**
   (<https://myaccount.google.com/security>).
2. Go to <https://myaccount.google.com/apppasswords>, create an app password named
   "HDS Payroll", and copy the **16‑character** code. Use it for **both**
   `SMTP_PASS` and `IMAP_PASS` (no spaces).

Save (**Ctrl+O**, Enter, **Ctrl+X**) and rebuild (**Step 4**).

### How HR uses it
- When an employee writes in "Talk to HR", the notification email titled
  `[HRT-123] Talk to HR — new message from ...` goes to the shared HR mailbox
  **and to each payroll admin's own email** (every active superadmin /
  payroll-admin account that has an email set), so whoever is online sees it first.
- HR **replies to that email normally.** Keep the `[HRT-123]` tag in the subject
  (just hit Reply and it stays). Your typed reply posts into the employee's chat
  within ~2 minutes; the quoted history is ignored automatically.
- Replies are only accepted from the HR mailbox or a staff/admin account's email.

---

## Keeping records (transcripts)
Every conversation — both **HR‑Maxxie** and **Talk to HR** — is saved automatically
and visible to admins under **Users & Access → HR Chats** and **Talk to HR**. Open
any conversation and click **🖨 Print / Save transcript** to print it or save a PDF
for the employee's 201 file.

---

## Quick troubleshooting
- **"HR‑Maxxie is not enabled"** → `HR_ASSISTANT_API_KEY` missing/mistyped; fix and rebuild.
- **Maxxie answers but email replies don't post back** → check SMTP + IMAP values and
  that the App Password is correct; the subject tag `[HRT-...]` must stay in the reply.
- **Nothing changed after editing `.env`** → you must run `docker compose up -d --build`
  again; the app only reads `.env` on (re)start.
- **Can't find `.env`** → it lives next to `.env.example` in the `server/` folder of
  your deploy directory. Use `cp server/.env.example server/.env` to create it.
