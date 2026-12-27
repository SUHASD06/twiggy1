process.env.AI_PROVIDER = "local";

const { initDatabase, closeDatabase } = await import("./apps/server/src/db/index.ts");
const { runMigrations } = await import("./apps/server/src/db/migrate.ts");
const { seedDatabase } = await import("./apps/server/src/db/seed.ts");
const { authenticateBearerToken, createEvalToken } = await import("./apps/server/src/services/auth.service.ts");
const { runGenieAgent } = await import("./apps/server/src/agent/agent.ts");

await initDatabase({ inMemory: true });
await runMigrations();
await seedDatabase({ force: true });

const { token } = await createEvalToken({
  label: "repro",
  diet: "nonveg",
  allergens: [],
  city: "Bengaluru",
  budget: 600,
});
const user = await authenticateBearerToken(token);
if (!user) throw new Error("no user");

const turns = [
  "suggest me some spicy food",
  "give me veg",
  "i don't like idli suggest me some more",
  "option 1",
];

const history: Array<{ role: "user" | "assistant"; content: string }> = [];
for (const text of turns) {
  history.push({ role: "user", content: text });
  const res = await runGenieAgent({ user, messages: history });
  history.push({ role: "assistant", content: res.reply });
  console.log("\nUSER:", text);
  console.log("TOOLS:", res.toolCalls.map((t) => t.tool).join(", "));
  console.log("CART:", res.cart.items.map((i) => `${i.quantity}x ${i.name} ${i.veg_type} ₹${i.unit_price}`).join(" | "), "total", res.cart.total);
  console.log("REPLY:", res.reply.slice(0, 500));
}

await closeDatabase();
