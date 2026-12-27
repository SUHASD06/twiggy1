import express from "express";
import cors from "cors";
import {
  ensureFoodKnowledge,
  foodClassificationImageDir,
  foodImageDir,
} from "./agent/food-knowledge.js";
import { env } from "./env.js";
import { initDatabase, getDbDriver } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { seedDatabase } from "./db/seed.js";
import { trainAndImportSwiggy } from "./db/import-swiggy.js";
import { trainExternalDatasets } from "./db/train-external.js";
import { createApiRouter } from "./api/routes.js";
import { handleMcpHttpRequest } from "./mcp/server.js";
import { startOrderSimulator, stopOrderSimulator } from "./simulator/order-simulator.js";

export function createExpressApp() {
  const app = express();
  const allowedOrigins = env.CORS_ORIGIN.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
          cb(null, true);
          return;
        }
        cb(null, true);
      },
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id"],
      exposedHeaders: ["Mcp-Session-Id"],
    }),
  );
  app.use(express.json({ limit: "2mb" }));
  app.use("/food-images", express.static(foodImageDir()));
  app.use("/food-classification-images", express.static(foodClassificationImageDir()));

  // MCP Streamable HTTP endpoint (authenticated per request via Bearer token)
  app.all("/mcp", handleMcpHttpRequest);

  // REST API & Health
  app.use(createApiRouter());

  return app;
}

async function main() {
  await initDatabase();
  await runMigrations();
  const seedInfo = await seedDatabase();
  const swiggyInfo = await trainAndImportSwiggy().catch((err) => {
    console.warn("[swiggy] auto-import skipped:", err instanceof Error ? err.message : err);
    return { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
  });
  const externalInfo = await trainExternalDatasets().catch((err) => {
    console.warn("[train] external catalog skipped:", err instanceof Error ? err.message : err);
    return { skipped: true, rowsScanned: 0, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
  });
  if (!externalInfo.skipped) {
    console.log(
      `[train] learned from data.json, swiggy.csv, and Zomato files: +${externalInfo.restaurantsImported} restaurants, +${externalInfo.dishesImported} dishes, ${externalInfo.vocabTerms} terms.`,
    );
  }
  ensureFoodKnowledge();
  startOrderSimulator();

  const app = createExpressApp();
  const server = app.listen(env.PORT, () => {
    console.log(
      `Twiggy Genie server listening on http://localhost:${env.PORT} (db=${getDbDriver()}, restaurants=${seedInfo.restaurants + swiggyInfo.restaurantsImported}, dishes=${seedInfo.dishes + swiggyInfo.dishesImported}, mcp=/mcp)`,
    );
  });

  const shutdown = () => {
    stopOrderSimulator();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun =
  process.argv[1] &&
  process.argv[1].replace(/\\/g, "/").endsWith("/src/index.ts") ||
  process.argv[1]?.replace(/\\/g, "/").endsWith("/dist/index.js");

if (isDirectRun) {
  main().catch((err) => {
    console.error("Server failed to start:", err);
    process.exit(1);
  });
}

