# Hosted AJS (accounts, private workspaces, admin limits)

The hosted launcher is a separate website for other people. It runs next to the normal app at http://localhost:5317, and that app has no login. Each person has the following:

- **An account.** People sign up and sign in with email + password, and sign out from the sidebar. "Continue with Google" is optional and appears only if you configure a Google client.
- **A private workspace.** Each account gets its own SQLite database and folders under `.data/hosted/workspaces/<account id>/`. Nobody can open another person's chats, snapshots or settings. The server checks this on every request, not just the UI.
- **Your models, through your connections.** People chat with the models you give them. Their calls use the connections you set up in Settings → Connections & billing; they never see the keys or that tab. Models that run on your personal ChatGPT plan are never offered to other people.
- **Just chat for people.** Their workspaces have no project folders, commands or file tools. Follow-ups, search, model choice and Export / Import context work.
- **Code runs on their own computer** (Milestones 23 and 24). Anyone can link their own computer with **Code → Link a computer** and, on that computer, **Runback: Link to Runback web** in VS Code. Code then lists that computer's VS Code chats, online or offline. Every Code task they start, on the website (from a phone too) or in VS Code, runs on that computer, with its own Runback, models and keys: **Runs on: <computer>** and the folder show before Send. This website only relays and shows the progress. It never runs their Code tasks and never uses your connections for them. Without a linked computer, Code shows the setup steps. See docs/VSCODE.md, Link to Runback web.
- **Code from anywhere** (Milestone 26). In Code, the message box has **Runs on** (each of their computers with its state) and one **Folder** choice: that computer's folders, **New folder…** or **Upload folder…**. An upload (a folder, files or a .zip, up to 50 MB and 5,000 files, without `node_modules`, `.git` and `.env`) passes through this website: it waits in `<directory>/link-uploads` only until their computer has fetched it, then it's deleted (at the latest after an hour). At most 3 uploads per account wait at once. If their computer already has a folder with that name, nothing is uploaded and the task runs in that folder.
- **No Code tasks on your server for people** (since Milestone 24). The website runs only their Just chat. The sample and Empty-folder projects that used to run here for them are refused, with the reason. Their older project chats stay readable but can't continue here. The admin's Code on this computer is unchanged.

**The admin signs in to the full app.** You get your existing chats, Settings (Project & model, Permissions, Connections & billing), every model and every project type, all on the same data as the normal app. Your own use has no limits.

**You are the admin.** The admin is the first account created, or the account whose email is in `RUNBACK_ADMIN_EMAIL`. The **Admin** link in the sidebar opens `/admin`. That page sets, per person:
- their daily spending limit in USD (0 means free models only);
- their requests per minute (0 means none);
- which of the enabled models they may use;
- whether they are blocked (a blocked person is signed out everywhere and can't sign in).

Empty fields use the service defaults. The admin page shows each person's usage today, but never their chats.

## Try it on this computer (local preview)

```bash
npm run hosted:local
```

Open **http://localhost:5319**, click **Create account**, and sign up. That first account is the admin, and it opens the full app with your existing chats and connections. Open a private window to sign up a second person: they see an empty, separate workspace with only the free scripted chat model until you give them more on **Admin**. Their models run on your connections (Settings → Connections & billing), so nothing needs to go in `.env`. The local preview only listens on this computer (127.0.0.1).

Optional, in `.env`:

```
RUNBACK_MODELS=openai/gpt-oss-20b,mock-chat-v1   # what new people get before you change it on Admin
RUNBACK_FREE_MODELS=openai/gpt-oss-20b           # never counted against spending limits
```

## Put it on the internet

1. Run the launcher on a server: `npm ci`, `npm run build:web`, `npm run hosted`. Put an HTTPS reverse proxy in front of it that forwards your public origin to `127.0.0.1:5319`. Supervise the launcher so it restarts automatically, and keep the data directory on a persistent disk.
2. Set the environment below in the server's secret/configuration store.
3. Visit the HTTPS site, create the admin account first (or set `RUNBACK_ADMIN_EMAIL`), and set limits for people on `/admin`.

| Variable | Meaning |
|---|---|
| `RUNBACK_PUBLIC_ORIGIN` | Required for `npm run hosted`. Canonical HTTPS origin, with no trailing slash. (`hosted:local` uses `http://localhost:5319`.) |
| `RUNBACK_MODELS` | Optional. Models new people get before you change them on Admin (default: the free scripted chat model). Auto picks the person's first allowed model. |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` | Optional. Keys can also be added in Settings → Connections & billing as the admin. |
| `RUNBACK_ADMIN_EMAIL` | Optional. This email is the admin. Without it, the first account created is. |
| `RUNBACK_FREE_MODELS` | Optional. Models you state are free on your keys (e.g. a free-plan Groq key). They never count against spending limits; requests per minute still apply. If the key is actually billed, you pay the provider. |
| `RUNBACK_USER_DAILY_USD` | Default daily allowance per person, reset at midnight UTC. Default 3. The admin can change it per person. |
| `RUNBACK_SERVICE_USD` | Total allowance across all people and days. Default 25. Raise it deliberately. |
| `RUNBACK_CALLS_PER_MINUTE` | Default requests per minute per person (messages sent and model calls). Default 20. The admin can change it per person. |
| `RUNBACK_PARALLEL_CALLS` | Simultaneous model calls per person. Default 2. |
| `RUNBACK_GOOGLE_CLIENT_ID` | Optional. A Google OAuth "Web application" client ID. Adds "Continue with Google" (verified personal @gmail.com accounts). Add your origin to its Authorized JavaScript origins. |
| `RUNBACK_MEMORY` | Optional. `off` turns memory across chats off for people (the admin keeps it). Each person's memory is private, in their own database; its small-model calls use only that person's allowed models and count against their allowance. |
| `HANDOFF_LAB_DATA_DIR` | Parent directory. Hosted data is always under its own `hosted/` subdirectory. Defaults to the project's `.data/`. |
| `PORT` | Port of the hosted launcher, default 5319. The normal app uses 5317. |

## Spending

- **Before each model call,** the service sets aside the most that call can cost. That amount comes from the actual request: its estimated input plus 25% margin, plus the model's maximum reply, at the configured catalog prices.
- **Checks before the call is sent:**
  - the person's daily limit;
  - the service total;
  - the person's requests per minute;
  - their parallel calls.
- **After the call,** the reservation becomes:
  - the provider's reported usage;
  - an estimate when the provider reports no counts;
  - $0 when the provider clearly rejected the call (any HTTP 4xx, or a refusal before sending) or when the model is listed as free.
- **Only genuinely unknown outcomes keep the full reservation:** network errors, timeouts and 5xx errors, including after a restart.
- **Prices are app estimates.** Check the catalog prices for the models you enable, and set provider-side spending limits where they exist.

## Data, security and existing installations

- `hosted/accounts.sqlite` stores:
  - accounts, with passwords only as scrypt hashes with a random salt;
  - hashed, expiring sessions (7 days);
  - roles, per-person limits and preferences;
  - the usage ledger.
- Sessions use HttpOnly cookies: `__Host-` prefixed and Secure over HTTPS, host-only on the local preview.
- Requests from other sites are refused (Origin check), and a tab from one account can't act for another.
- Failed sign-ins are limited to 10 per email and per address in 15 minutes.
- **Linked computers** (Milestone 23) are in `hosted/accounts.sqlite` too: one-time link codes and link tokens only as SHA-256 hashes, each computer's account, name and last contact, the requests sent from the browser, and the copies of its VS Code chats (secrets removed on the computer before they're sent). Unlinking deletes that computer's copies. A computer talks only to `/link/api/*` with its token; each account's browser sees only its own computers. Wrong link codes are limited to 20 per address in 15 minutes.
- **Behind a tunnel** (ngrok, Cloudflare Tunnel) every visitor arrives from the tunnel's own address, so the per-address limits above count everyone together: a burst of wrong sign-ins or wrong link codes can make others wait 15 minutes. The per-email sign-in limit is unaffected.
- Back up the hosted directory with SQLite-aware backups, or stop the service for a consistent copy. Protect the backup as private chat data.
- Existing local chats stay in the normal app. To give someone background from a local chat, use **Export context** there, send them the Markdown, and they use **Import context** in their hosted workspace.
