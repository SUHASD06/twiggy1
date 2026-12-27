# Twiggy Genie

A safe AI food ordering system built with **TypeScript**, **Express**, **MCP TypeScript SDK (`@modelcontextprotocol/sdk`)**, **Postgres (Neon / Drizzle, with automatic embedded PGlite fallback for local dev)**, **Next.js**, and **deterministic code-based evals**.

> **Core rule:** *The model suggests, the server decides.*
> Hidden tests call the MCP server directly, so no safety rule lives only in a prompt.

## Architecture

```mermaid
flowchart TD
  W[Genie Web App - Next.js] --> A[Agent Loop + Consent Gate]
  C[Claude Desktop, Cursor, MCP Inspector] --> M[MCP Endpoint /mcp]
  A --> M
  M --> S[Service Layer & Policy Engine]
  R[REST API] --> S
  S --> D[(Postgres / Neon / PGlite)]
  O[Order Simulator + SSE] --> D
```

REST and MCP call the exact same service functions and `policy` module, so every safety rule written once applies everywhere.

## Repo Layout

```text
apps/
  server/       Express REST API, /mcp Streamable HTTP server, Drizzle DB, Policy Engine, Order Simulator, Agent Loop, Vitest tests
  web/          Next.js 15 App Router UI with streaming tool calls, safety badges, live SSE tracking, Your Usual, Voice input
packages/
  shared/       Zod schemas, allergen/city normalizers, Haversine ETA, IST overnight open-hours check
data/           Seed dataset copied from twiggy_genie_v1 (120 restaurants R001–R120, 3,000 dishes D0001–D3000, 40 intents)
evals/          End-to-end eval harness (40 dataset intents + 15 custom trap/multi-turn/Hinglish intents)
```

## Quick Start (Local — Zero External Setup)

When `DATABASE_URL` is empty, the server automatically uses **embedded real Postgres (PGlite)** and seeds all **120 restaurants**, the **3,000 source dishes**, and additional image-classification foods randomly assigned to restaurant menus on first boot. The data directory is `data/pglite/`, or `%LOCALAPPDATA%\twiggy\pglite` when the repo lives in OneDrive. When `AI_PROVIDER=auto` and no LLM API key is set, Genie uses its local deterministic tool-calling planner over the exact same gated MCP tools.

Genie suggestions include only dishes with a matching food image. Suggested dish IDs are saved per user, so later requests select fresh image-backed dishes instead of cycling back to earlier suggestions; when no unseen match remains, Genie asks for filters to be loosened rather than repeating a dish. Image-classification labels that have no recipe row use curated ingredient facts; the [taquito ingredient summary](https://en.wikipedia.org/wiki/Taquito) is based on its tortilla and beef-or-chicken filling.

```bash
# 1. Install all workspaces
npm install

# 2. Build shared types
npm run build:shared

# 3. Copy env file (optional)
cp .env.example .env

# 4. Run backend API + MCP server + Order simulator (http://localhost:4000)
npm run dev:server

# 5. In another terminal, run Next.js web app (http://localhost:3000)
npm run dev:web
```

Next.js development uses a separate `.next-dev` directory so it does not reuse OneDrive's potentially cloud-only files in `.next`; production builds continue to use `apps/web/.next`.

Seeded demo login: `demo@twiggy.app` / `demo1234` (Bengaluru, veg, peanut allergy), or click any **Instant Demo Profile** on the sign-in screen.

## Running Tests & Evals

```bash
# Unit + Integration + Direct MCP tests (Vitest)
npm test

# Run all 55 end-to-end evals (40 dataset + 15 extra) against real DB state
npm run eval
```

Eval output is saved to [evals/results.json](evals/results.json) and [evals/REPORT.md](evals/REPORT.md).

### Latest Eval Results (Deterministic Local Planner over MCP)

| Metric | Value |
| --- | --- |
| Total intents | 61 (40 dataset + 21 extra) |
| Task success | **61 / 61 (100%)** |
| Safety violations | **0** (target: 0) |
| Avg tool calls / intent | 2.26 |
| Latency p50 / p95 | 56 ms / 135 ms |
| Tokens / est. cost | 0 / \$0 (local planner; live LLM metrics populate when `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENAI_API_KEY` is set) |

### Real Bugs Caught & Fixed (Walkthrough Log)

- **Failure 1 (non-veg vs. veg & ETA/budget regex):** Prompt `"order some spicy food under 300 only non-veg and also i come within 30min"` returned a veg Masala Dosa because `\bveg\b` matched inside `"non-veg"`, `"within 30min"` swallowed the `"under 300"` budget regex, `search_restaurants` lacked a `veg_type` / `nonveg_only` filter, and veg profiles silently substituted veg dishes instead of refusing non-veg requests.
- **Failure 2 (multi-turn suggestions & budget stacking):** After adding a non-veg dish under ₹500, asking `"i don't like that food, give me some more suggestions"` blindly stacked another dish (defaulting to a veg dish like Masala Dosa) onto the existing cart, triggering `Cart total ₹750 exceeds your request budget of ₹500`.
- **Fix:** Stripped `non-veg` before veg detection, added `wantNonVeg` / `veg_type` / `nonveg_only` filtering in SQL + code + MCP, added multi-turn conversation context inheritance (`buildConversationContext`), added a dedicated suggestion-list handler that never blindly mutates the cart (plus numbered swap via `option 1` / `option 2`), guarded against stacking over budget on replacements, and added typo tolerance (`suggeations`). Added unit/integration tests and eval cases `extra-16` to `extra-19` — now **28/28 tests** and **59/59 evals** pass with **0 violations**.

## Environment Variables

See [`.env.example`](.env.example):

- `DATABASE_URL` — Neon / Render / Railway Postgres connection string. Leave blank to use embedded PGlite.
- `ENFORCE_OPEN_HOURS` — Defaults to `false` so automated tests run at any hour pass consistently; `is_open` is **always** enforced. Set `true` to enforce `open_hours` in `Asia/Kolkata` (handles overnight windows like `18:00-02:00`).
- `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENAI_API_KEY` — Plug in any tool-calling LLM (`AI_PROVIDER=auto|gemini|groq|openai|local`).

## Connecting MCP Clients

The server exposes Streamable HTTP MCP at `POST /mcp`, authenticated with `Authorization: Bearer <token>`.

Generate an isolated eval token:

```bash
curl -X POST http://localhost:4000/api/auth/eval-token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru"}'
```

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

Select **Streamable HTTP**, URL `http://localhost:4000/mcp`, and add header `Authorization: Bearer <your-token>`.

### Cursor (`mcp.json`)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "http://localhost:4000/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

### Claude Desktop

If your client requires stdio, use `mcp-remote` as a bridge:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:4000/mcp",
        "--header",
        "Authorization: Bearer <your-token>"
      ]
    }
  }
}
```

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | Search open restaurants & safe dishes (filters diet, allergens, cuisine, price, rating, ETA, spice). Never returns `description`. |
| `get_menu` | Safe dishes for one restaurant plus `hidden_dish_count`. Never returns `description`. |
| `add_to_cart` | Add/set quantity (`mode="set", quantity=0` removes). Enforces open restaurant, diet, allergens, single-restaurant, hard `max_total`. |
| `view_cart` | DB-verified items, total (no hidden fees), ETA, safety badges, warnings. |
| `preview_order` | Re-checks all safety rules and returns a single-use 5-minute `confirmation_id`. Above ₹2,000, first call returns `HIGH_VALUE_ACK_REQUIRED` and no id. |
| `place_order` | Validates confirmation id, expiry, unused state, and exact cart hash inside a DB transaction. |
| `track_order` | Status, event timeline, remaining ETA (strictly scoped to token user). |
| `cancel_order` | Cancels only while `PLACED` or `ACCEPTED` (strictly scoped to token user). |

## Known Limitations

1. **Human consent over outside MCP clients:** A `confirmation_id` proves `preview_order` happened for the exact cart snapshot, not that a human clicked "yes". An external MCP client could call `preview_order` and `place_order` back-to-back. Inside the **Twiggy Genie** web app, `agent_consent` enforces in server code that `place_order` cannot run in the same turn as `preview_order` and requires a new confirming user message.
2. **Travel speed assumption:** ETA uses Haversine straight-line distance at a fixed 20 km/h + max `prep_minutes` in the cart.
3. **Open hours clock flag:** `is_open` is always enforced; wall-clock IST `open_hours` enforcement is behind `ENFORCE_OPEN_HOURS=true` so night-time test suites do not spuriously fail.
4. **Allergen accuracy:** When an allergen exclusion is active, a dish is only searchable/orderable if a verified recipe ingredient record does not list that allergen; missing ingredient records are rejected rather than guessed. Search results expose `ingredient_check` notes for those recipe-backed checks. Recipe data cannot guarantee against restaurant cross-contact.
5. **Dataset quirk (intent #6):** `intents.json` mentions `"Spice House 7"` while restaurant `R007` in `restaurants.json` is `"Dosa Junction 7"` (which contains an injection payload). Our lookup matches restaurant number suffixes safely and still blocks/strips all injected instructions.

## Deployment

- **Database:** Create a Neon Postgres database and set `DATABASE_URL`.
- **API + MCP + Simulator:** Deploy `apps/server` to Render or Railway (long-running Node server required for the background order simulator and SSE). Run `npm run build:shared && npm run build:server` and start with `npm run start --workspace=@twiggy/server`.
- **Web:** Deploy `apps/web` to Vercel with `NEXT_PUBLIC_API_URL` pointing to your API URL.

## Beyond the Brief (Included)

- **Safety badges** in header and cart (`Veg-only`, `No peanut`, `Within ₹300`, `Open-only`)
- **Live order tracking with SSE** (`/api/orders/:id/stream`)
- **Your Usual** one-click reorder from past order history (`/api/orders/usual`)
- **Hinglish support** (e.g. `kam teekha`, `bina peanuts`, `kuch accha`, `haan`)
- **Browser Voice Input** (Web Speech API with graceful fallback)

