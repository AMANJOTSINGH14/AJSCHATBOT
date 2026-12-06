# Provider connections: setup guide and documentation record

AJS connects to model providers in two ways: **API keys**, and **official account sign-ins that authorize model inference**. This page explains how to connect each provider, what each connection is billed to, and what the official documentation said when this was built.

**Documentation verified: 2026-12-05.** Provider rules change. Re-check the linked pages before relying on them, and update this file and `config/models.json` when they change. Any details below that came from a summarised page, not verbatim text, are marked *(summary)*.

---

## The connection rule (every provider)

Chat attachments use the selected connection. The Gemini, OpenAI Responses and Claude Messages adapters send image and PDF content directly in the request. The two Groq GPT-OSS models accept text only. Attachment verification used simulated Gemini HTTP and OpenAI/Claude request serialization. OpenAI documents image and file inputs for eligible ChatGPT-plan models. [ChatGPT-plan input support](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

1. **Connections:** a provider can have an API key, an account connection, or both. You can add a key at any time; adding one never removes an account connection.
2. **Default connection:** when a provider has both, you choose which is the default. New runs use the default. A run is pinned to the connection it started with.
3. **Selected provider not connected yet:** the run is created and paused (task, provider, model and checkpoint kept). It offers, in order:
   - an existing authorized account connection;
   - the provider's official sign-in, where one exists and AJS can use it;
   - a link to the provider's key page and a field to save the key.

   Once the connection is ready, you resume the run and it continues from its checkpoint.
4. **Nothing changes silently:** the provider, model, connection and billing method never change without you. A failed free-tier request never triggers a paid retry.

---

## OpenAI

| Option | Status in AJS | Billed to |
|---|---|---|
| **Use an OpenAI API key** | Supported (`OPENAI_API_KEY` or Settings) | Your OpenAI API account (pay as you go) |
| **Continue with ChatGPT** | Implemented per the documented open-source/local-app flow. **Preview.** Sign-in verified with a real account on 2026-12-05 (dynamic registration accepted, plan usage approved, 8 plan models listed); a model reply through the plan was not yet tested. | Your ChatGPT plan allowance (Go, Plus, Pro, Business), not API billing |

**API key page:** https://platform.openai.com/api-keys

**What the docs say** (read 2026-12-05):
- **Overview:** https://developers.openai.com/siwc and https://developers.openai.com/siwc/token-sharing-open-source. "These docs explain ChatGPT plan usage for open-source and locally hosted apps." Paid or remotely hosted apps must use the interest form: https://openai.com/form/sign-in-with-chatgpt-interest/
- **Client IDs:** https://developers.openai.com/siwc/request-client-id says "Sign in with ChatGPT is currently offered to a select group of commercial partners." The help article (https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) says "We've launched with a limited set of partners."
  - **Open question:** no page says whether any locally hosted open-source app may use dynamic registration without approval. AJS implements the documented local flow and labels it *preview*. If OpenAI refuses the registration, the connection is marked "registration unavailable".
- **Sign-in flow:** https://developers.openai.com/siwc/token-sharing-open-source/sign-in
  - The authorize endpoint is `https://auth.openai.com/api/accounts/authorize`, with:
    - `client_id=dynamic_agent_client` (first registration) or the issued `oaiapp_…` id;
    - `agent_name_hint` (first registration only), `ext_agent_host_id` (a stable per-host id, e.g. `urn:uuid:…`);
    - `response_type=code`, a `redirect_uri` loopback on **127.0.0.1** (not `localhost`; only the port may vary);
    - `scope`: identity is `openid profile email`; plan usage is `offline_access resource.invoke chatgpt.tokens.use.direct`;
    - `resource=https://api.openai.com/v1`, `state`, `nonce`, PKCE `S256`.
  - The callback returns `code`, `state`, the issued `client_id` and the granted `scope`. Denial returns `error=access_denied`.
  - The token endpoint is `https://auth.openai.com/api/accounts/oauth/token`, form-encoded, with `client_id`, `code`, `code_verifier`, `redirect_uri`, `resource`. There is no client secret.
  - Refresh uses `grant_type=refresh_token`, `client_id`, `refresh_token`, `resource`. The refresh token rotates. Access tokens last 3600 s; refresh tokens last 30 days.
  - **"A valid ID token alone does not authorize ChatGPT plan usage."** AJS checks the granted scopes for `chatgpt.tokens.use.direct`. Without it, the connection is **identity only** and inference stays disabled.
- **Models and inference:** https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference and `.../preview-limitations`.
  - Requests go to `POST https://api.openai.com/v1/responses` with `Authorization: Bearer <access token>`, `store: false` and `stream: true`.
  - These fields are not supported: `max_output_tokens`, `temperature`, `top_p`, `metadata`, `user`, `prompt`, `truncation`, among others.
  - Models come from `GET https://api.openai.com/v1/models` filtered to `visibility == "list"` (use `slug`).
  - *Unverified:* the docs say to "group function/custom tools in namespaces or supply them through additional_tools". AJS sends standard function tools, and this has not been verified against the live service.
- **Errors:** https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery

  | Error | AJS's response |
  |---|---|
  | `subscription_sharing_usage_limit_exceeded` (429) | Pause: plan limit reached |
  | `subscription_sharing_usage_unavailable` (503) | Retry with backoff |
  | `subscription_sharing_user_not_eligible` (403) | Pause: account not eligible |
  | `subscription_sharing_invalid_user` (401) | Pause: reconnect |
  | Refresh fails with `invalid_grant` | Pause: reconnect |

  "OpenAI does not silently switch the request to another billing path." Neither does AJS.
- **Plans and controls:** "ChatGPT Go, Plus, Pro, and Business subscribers can choose to use their plan in participating commercial apps and sites" (help article). Users disconnect in ChatGPT under Settings → Security and login → Login connections.

---

## Anthropic

| Option | Status in AJS | Billed to |
|---|---|---|
| **Use an Anthropic API key** | Supported (`ANTHROPIC_API_KEY` or Settings) | Your Claude Console organization (pay as you go) |
| **Sign in with a personal Claude subscription (Free/Pro/Max)** | **Not offered: Anthropic does not permit it** | n/a |
| **Link your Claude organization** (Claude Platform OAuth, Linked billing, beta) | Implemented, but **shown only when this install is registered** (see requirements). Not verified with a real account. | The linked customer's Claude Console organization, at its own rates |

**API key page:** https://platform.claude.com/keys/api-keys (docs: https://platform.claude.com/docs/en/get-api-key)

**What the docs say** (read 2026-12-05):
- **Personal subscription login is not allowed.** https://code.claude.com/docs/en/legal-and-compliance says "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications" or "to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users". Developers "should use API key authentication through Claude Console or a supported cloud provider".
  - https://code.claude.com/docs/en/agent-sdk/overview says "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products." Approval is through Anthropic sales; no self-serve process is documented.
- **Linked billing** ("Link your Claude organization"): https://platform.claude.com/docs/en/manage-claude/oauth-apps/overview, `.../linked-billing`, `.../endpoints-and-parameters`, `.../linked-billing/set-up-your-app`, `.../linked-billing/test-and-publish`, `.../linked-billing/errors`; and help-centre articles https://support.claude.com/en/articles/18467110 and https://support.claude.com/en/articles/18467148.
  - **Who pays:** the customer's Claude Console organization, billed by Anthropic "at Acme's own rates", under that organization's existing billing terms.
  - **Requirements for whoever operates the app:**
    - an Admin in a Claude organization that pays Anthropic directly (prepaid credits or invoiced billing);
    - an OAuth app created in the Console with "Bill and link to organizations" and the Linked Billing Terms accepted;
    - client authentication by **JWT client assertions from your own identity provider** (Workload Identity Federation). **Anthropic issues no client secrets.**
    - an operator service account and a default workspace;
    - registered redirect URIs: local `http://localhost:*/callback`-style URIs may use HTTP.
  - **Limits while testing:** new apps start in testing, with at most 10 test users, each capped at $50 per month. Publishing requires a verified domain and Anthropic review (invoiced billing skips these).
  - **Who can link:** a customer needs the Admin or Billing role in a Claude organization that pays Anthropic directly. Cloud-marketplace organizations and subscription-only accounts are not eligible.
  - **Flow** *(endpoint table verbatim; some request details summary)*:
    - PAR `POST https://auth.claude.com/v1/oauth/par`, then `https://auth.claude.com/oauth/authorize?client_id&request_uri`, then token `POST https://auth.claude.com/v1/oauth/token`, and revoke at `/v1/oauth/revoke`.
    - Scope `billing:attribution` (plus `offline_access` for refresh), `connection_type=organization_shared`, `connection_auth_target=platform`, and a `user_profile_id` created by the operator (`POST https://api.anthropic.com/v1/user_profiles`).
    - The callback includes `iss=https://identity.anthropic.com/users`.
    - The customer access token goes in `Authorization: Bearer` **with no `x-api-key`**. "On /v1/messages … the access token alone bills the customer."
  - **Errors:**
    - 402 `linked_organization_spend_limit_reached` or `linked_organization_billing_unavailable`;
    - 403 `user_profile_billing_not_authorized`;
    - 401 for an expired or revoked token;
    - 429 `enforced_spend_limit_reached`.
  - **Fit for a local app:** the docs describe a hosted back end throughout, and say nothing about desktop or local apps. A normal local install doesn't meet the requirements, so AJS hides this option until an operator configures it (see [Configuring linked billing](#configuring-anthropic-linked-billing-operators-only)).

---

## Google Gemini

| Option | Status in AJS | Billed to |
|---|---|---|
| **Use a Gemini API key** (`GEMINI_API_KEY`) | Supported | The key's Google Cloud project: free tier or paid tier depending on that project's billing |
| **Continue with Google** (OAuth, desktop client) | Implemented per the Gemini OAuth quickstart. Not verified with a real account. | The Cloud project you name, sent as `x-goog-user-project`, which is used "for quota and billing purposes" |

**API key page:** https://aistudio.google.com/apikey (it now redirects to https://aistudio.google.com/api-keys)

**What the docs say** (read 2026-12-05; ai.google.dev pages redirect to aistudio.google.com/docs):
- **OAuth quickstart:** https://ai.google.dev/gemini-api/docs/oauth
  1. Enable the Generative Language API (https://console.cloud.google.com/flows/enableapi?apiid=generativelanguage.googleapis.com).
  2. Configure the consent screen: Google Auth platform → Audience → External, and add yourself as a **test user**.
  3. Create an OAuth client of type **Desktop app**.
  4. The quickstart uses the scopes `https://www.googleapis.com/auth/cloud-platform` and `https://www.googleapis.com/auth/generative-language.retriever`, sending `Authorization: Bearer …` and `x-goog-user-project: <project>`.

  **The page does not state that these scopes authorize `generateContent`; it only demonstrates `models.list`.** So AJS marks a Google connection *ready* only after a real authorized call succeeds: it lists models, then counts tokens on the chosen model.
- **Quota and billing project:** https://docs.cloud.google.com/apis/docs/system-parameters says `X-Goog-User-Project` is "A caller-specified project for quota and billing purposes", and requires `serviceusage.services.use`.
- **Billing status:** `GET https://cloudbilling.googleapis.com/v1/projects/{id}/billingInfo` (scope `cloud-platform`; needs `resourcemanager.projects.get`). AJS reads `billingEnabled` *(the field description was not verified on the response page)*. If the call fails, billing is recorded as **unknown**.
- **Free vs paid:** https://ai.google.dev/gemini-api/docs/billing says "Billing for the Gemini API is based on your payment history." New accounts start on the free tier; linking a billing account and prepaying moves you up a tier. On the free tier, data is "Used to improve our products"; on the paid tier it is not (https://ai.google.dev/gemini-api/docs/pricing).
- **Models:** `generateContent` is "still supported … considered a legacy API" (`llms.txt`). AJS uses `POST /v1beta/models/{model}:generateContent` because its tool-calling shapes are documented.
  - **Thought signatures must be returned unchanged:** "you must pass back thought signatures during function calling" (https://ai.google.dev/gemini-api/docs/thought-signatures). AJS replays the model's own parts verbatim.
- **Free-tier models with function calling** (model pages, last updated July 2026):

  | Model | Free tier | Paid price per 1M tokens (input / output) |
  |---|---|---|
  | `gemini-3.5-flash-lite` | free of charge | $0.30 / $2.50 |
  | `gemini-3.6-flash` | free of charge | $0.75 / $3.75 through 2026-12-31; $1.50 / $7.50 from 2027-01-01 |

  Both support function calling. Free-tier request limits are **not published** in the docs; they are per project and shown at https://aistudio.google.com/rate-limit.
- **Errors:** https://ai.google.dev/gemini-api/docs/troubleshooting

  | Status | Meaning | AJS's response |
  |---|---|---|
  | 429 `RESOURCE_EXHAUSTED` | Rate or quota limit | Retried within the run's retry limit, then paused |
  | 402 `RESOURCE_EXHAUSTED` | Prepay balance depleted | Paused |
  | 403 `PERMISSION_DENIED` | Rejected key or permission | Paused |
  | 400 with `API_KEY_INVALID` | Invalid key | Paused |

**A Google sign-in, or a model on the free-tier list, does not by itself make a request free.** AJS calls a Gemini connection "verified free" only when the model is on the free tier and the project's `billingEnabled` is `false`. That needs Google sign-in; for an API key it requires your confirmation, and the UI says which.

---

## Groq

| Option | Status in AJS | Billed to |
|---|---|---|
| **Use a Groq API key** (`GROQ_API_KEY`) | Supported | Your Groq organization: the Free plan, or the Developer plan if you upgraded |
| **Account sign-in** | **Not offered: Groq documents no third-party OAuth.** "Open Groq Console to create a key" opens the key page and leaves the connection *pending* until you paste a key. | n/a |

**API key page:** https://console.groq.com/keys

**What the docs say** (read 2026-12-05):
- **Models:** https://console.groq.com/docs/models. `openai/gpt-oss-120b` and `openai/gpt-oss-20b` are **Production** models with a 131,072-token context and 65,536 max completion tokens.
  - Developer-plan prices: $0.33 / $0.71 per 1M tokens (120b) and $0.17 / $0.36 (20b).
  - The developer is **OpenAI** (U.S.) and the host is **Groq**.
- **Tool use:** https://console.groq.com/docs/tool-use lists both gpt-oss models with tool use "Yes" (parallel tool use "No").
- **Limits:** https://console.groq.com/docs/rate-limits.
  - The page has a Free/Developer toggle. The extracted table for gpt-oss-120b shows 30 RPM, 1K RPD, 8K TPM and 200K TPD, but the page text says the table shows Developer-plan base limits, and the models page lists 1K RPM / 250K TPM for the Developer plan. **These are inconsistent.** Your real limits are at https://console.groq.com/settings/limits.
  - A 429 is returned with `retry-after`. `x-ratelimit-remaining-requests` refers to the daily request count.
- **Inference:** OpenAI-compatible `POST https://api.groq.com/openai/v1/chat/completions` with `Authorization: Bearer $GROQ_API_KEY` (https://console.groq.com/docs/openai).
- **Free plan cost:** the pricing page (https://groq.com/pricing) did not show plan prices in the fetched content. AJS can't read your Groq plan, so "free" for Groq means **you confirmed** your organization is on the Free plan, and the UI says so.

---

## Billing basis shown in Settings and before every live run

| Basis | Meaning |
|---|---|
| **Subscription allowance** | Uses your ChatGPT plan's limits, not API billing. Only allowed when you opt in to subscription-backed usage. |
| **Verified free API tier** | The model is on the provider's documented free tier, and the account is on the free tier: checked by AJS (Gemini via Google sign-in: billing disabled), or **confirmed by you** where the provider offers no check (Groq, Gemini API key). The label says which. |
| **Paid API usage** | Billed per token to an API account (OpenAI or Anthropic key, a Claude organization link, or a Gemini or Groq account on a paid tier). |
| **Unknown** | AJS can't tell, for example a Gemini key whose project billing hasn't been confirmed. |

**Free API usage only** (Settings) excludes *paid* and *unknown* connections from Auto routing and refuses them for manual selection. Subscription-backed usage is a separate opt-in.

## Configuring Anthropic linked billing (operators only)

This applies only if you operate AJS for others and have registered a Claude OAuth app as described above. Set these in `.env`:

```
ANTHROPIC_LINK_CLIENT_ID=clid_...
ANTHROPIC_LINK_REDIRECT_URI=http://localhost:5317/oauth/anthropic/callback   # must be registered on the OAuth app
ANTHROPIC_LINK_ASSERTION_COMMAND=...   # prints a JWT client assertion from your identity provider
ANTHROPIC_LINK_OPERATOR_TOKEN_COMMAND=...   # prints the operator service account's access token (WIF)
```

Without all four, the option stays hidden and Settings explains why.

---

## Verification status (2026-12-05)

| Path | Passed locally (mocked provider responses, `tests/connections.test.ts`) | Verified with a real account or key |
|---|---|---|
| Zero credentials: everything offered, mock demo works | yes | n/a |
| OpenAI API key → inference | yes (contract tests) | **no** |
| Continue with ChatGPT → plan usage → the paused run resumes | yes: authorize parameters, token exchange, scope check, model list, streamed `store:false` requests without `max_output_tokens` | **yes** (2026-12-05, the user's own account): registration accepted, plan-usage scope granted, 8 models listed; real model calls succeeded through the plan (`gpt-6.2-sol` chats, `gpt-6-luna` project runs with tool calls). When the plan's limit for outside apps ran out, the run paused with `subscription_sharing_usage_limit_exceeded` as designed. |
| ChatGPT identity-only sign-in / denied consent / rejected registration | yes: inference stays disabled | **no** |
| Anthropic API key → inference | yes (contract tests) | **no** |
| Link your Claude organization | yes: user profile, PAR with client assertion, issuer check, Bearer inference without `x-api-key` | **no**: needs a registered OAuth app and identity provider |
| Gemini API key → tool loop (thought signatures replayed) | yes | **yes** (2026-12-05, the user's key, `gemini-3.5-flash-lite`): chats, a project run with tool calls, an image attachment |
| Continue with Google → API verification + billing check | yes | **no** |
| Google sign-in expired → the run pauses for reconnect, no fallback | yes | **no** |
| Groq: console (pending) → key → the original run resumes → tool loop | yes | **key → real chats: yes** (2026-12-05, the user's key, `openai/gpt-oss-120b`); the console → pending → resume path: no |
| Daily free-tier quota → checkpointed pause, no duplicate tool run, no paid fallback, retry later | yes (Gemini) | **no** |
| Adding OpenAI or Anthropic keys later keeps the account connection, the default and earlier runs | yes | n/a |
| Upgrade from schema v7: runs, settings, `.env` keys and saved secrets survive | yes | n/a |

Live checks are opt-in: put keys in `.env` and run `npm run test:live`, which makes one tiny call per configured provider. It has not been run yet: it reads keys only from `.env`, and the verified paths above used keys and sign-ins saved in the app. Only a passing live run justifies marking a model live-verified in `config/models.json`. Successful real runs through AJS count: `gemini-3.5-flash-lite`, `openai/gpt-oss-120b` and `gpt-6.2-sol` are marked, each with what was verified.
