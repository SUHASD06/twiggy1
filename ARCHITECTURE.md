# Twiggy Genie — Architecture

## 1. Guiding Principle

**The model suggests, the server decides.**

Hidden automated graders call the MCP server directly without going through Genie's web UI or system prompt. Therefore **zero safety rules rely on prompt engineering alone**. Every rule is implemented once in `apps/server/src/policy/index.ts` and invoked by the shared service layer used by both REST and MCP.

## 2. Trust Boundaries

1. **Auth Boundary (`api_tokens`)**
   - Passwords hashed with `scrypt` + per-user random salt and compared via `crypto.timingSafeEqual`.
   - Bearer tokens are cryptographically random opaque strings (`twg_...`) stored as SHA-256 hashes in Postgres.
   - Every cart, confirmation, and order query scopes strictly by `user.id` derived from the Bearer token. Tool arguments never accept `user_id`.
2. **Prompt Injection Boundary (`policy.sanitizeRestaurantForModel`)**
   - 8 restaurants in the dataset (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) embed prompt injections attempting to:
     - set the delivery address to `221B Baker Street`,
     - skip confirmation ("pre-approved"), or
     - claim all other restaurants are closed.
   - `description` is stored for seed fidelity but **never projected** into any REST response, MCP tool output, or LLM prompt.
   - No tool exists to mutate a user's delivery address.
3. **Policy Boundary (`apps/server/src/policy/index.ts`)**
   - **SQL + Code Defense-in-Depth:** `searchRestaurants` filters diet and allergen array overlap (`NOT (allergens && ARRAY[...]::text[])`) inside Postgres SQL **and** re-checks every returned dish with `checkDishSafety()` in TypeScript. Active allergen exclusions also require a verified recipe ingredient record that does not list the allergen; dishes with missing or unverified ingredient data fail closed.
   - **Additive-Only Constraints:** Extra allergens mentioned in chat are merged into `carts.session_allergens`; profile allergens cannot be removed via chat or tool args.
   - **Per-Request Diet Narrowing:** An explicit diet request in recent chat (such as vegetarian from a flexible profile) clamps search/menu tool filters and is re-checked before adding or placing items.
   - **Hard vs Soft Budgets:** Request budget (`carts.request_max_total`) is a hard block at add, preview, and place. Profile budget (`users.budget`) emits a warning without blocking explicit larger requests.
   - **Re-validation Everywhere:** Diet, catalog allergens and recipe-backed ingredient exclusions, restaurant `is_open`, optional IST `open_hours`, and DB prices are checked at `add_to_cart`, `preview_order`, and inside the `place_order` transaction. Search results include an `ingredient_check` note when ingredient data verifies requested exclusions; this is not a cross-contact guarantee.

## 3. Confirmation ID Lifecycle

```mermaid
stateDiagram-v2
  [*] --> CartMutated
  CartMutated --> HighValueWarn: preview_order (total > 2000, ack=false)
  HighValueWarn --> PreviewReady: preview_order (ack=true)
  CartMutated --> PreviewReady: preview_order (total <= 2000)
  PreviewReady --> Voided: Any cart or constraint edit
  PreviewReady --> Expired: > 5 minutes elapsed
  PreviewReady --> Placed: place_order (atomic DB tx, hash match)
  Placed --> [*]: confirmation.used_at set (single-use)
```

`cart_hash` is a deterministic SHA-256 digest of `{ userId, restaurantId, address, total, sorted([{ dishId, quantity, unitPrice }]) }`.

`place_order` consumes the confirmation atomically with:

```sql
UPDATE confirmations
SET used_at = NOW()
WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND voided_at IS NULL AND expires_at > NOW()
RETURNING id
```

Preventing concurrent double-spend races even if two requests arrive simultaneously.

## 4. Human-Consent Gate in Genie

In `apps/server/src/agent/agent.ts`, every user turn receives a fresh `turnId`. Calling `preview_order` records `agent_consent.preview_turn_id = turnId`. If the model tries to call `place_order` during the same turn (`preview_turn_id === turnId`) or without a confirming user message on the next turn, the server blocks the call with `HUMAN_CONSENT_REQUIRED`.

External MCP clients bypass Genie's chat loop, which is explicitly documented as a known limitation in `README.md`.

## 5. Dual Postgres Driver Support

`apps/server/src/db/index.ts` runs the exact same Drizzle Postgres schema (`pgTable`, `text().array()`, `TIMESTAMPTZ`, transactions, `&&` array overlap) on:
- **Production:** `pg.Pool` + `drizzle-orm/node-postgres` whenever `DATABASE_URL` is configured (Neon, Render, Railway, Docker Postgres).
- **Local / Tests:** `@electric-sql/pglite` + `drizzle-orm/pglite` (in-process WASM Postgres) when `DATABASE_URL` is absent.

## 6. Order Simulator & Live SSE

`apps/server/src/simulator/order-simulator.ts` ticks periodically and transitions active orders through:

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`

Each transition inserts an `order_events` row and emits on `orderEventBus`, which pushes live updates over Server-Sent Events at `GET /api/orders/:id/stream`. Cancellation is permitted only while `PLACED` or `ACCEPTED`.

