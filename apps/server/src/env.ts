import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(SERVER_ROOT, "..", "..");

function loadDotEnv() {
  const candidates = [path.join(REPO_ROOT, ".env"), path.join(SERVER_ROOT, ".env")];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith("\"") && val.endsWith("\"")) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

loadDotEnv();

function defaultPgliteDir(): string {
  const inRepo = path.join(REPO_ROOT, "data", "pglite");
  // OneDrive file sync corrupts PGlite's data files, which then crashes the API on startup.
  if (/[\\/]OneDrive([\\/]|$)/i.test(REPO_ROOT)) {
    const base = process.env.LOCALAPPDATA || os.tmpdir();
    return path.join(base, "twiggy", "pglite");
  }
  return inRepo;
}

export const env = {
  PORT: Number(process.env.PORT ?? "4000"),
  NODE_ENV: process.env.NODE_ENV ?? "development",
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? "http://localhost:3000",
  DATABASE_URL: (process.env.DATABASE_URL ?? "").trim(),
  PGLITE_DIR: (process.env.PGLITE_DIR ?? defaultPgliteDir()).trim(),
  ENFORCE_OPEN_HOURS: process.env.ENFORCE_OPEN_HOURS === "true",
  SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED !== "false",
  SIMULATOR_TICK_MS: Number(process.env.SIMULATOR_TICK_MS ?? "5000"),
  SIMULATOR_STEP_MS: Number(process.env.SIMULATOR_STEP_MS ?? "15000"),
  AI_PROVIDER: (process.env.AI_PROVIDER ?? "auto").toLowerCase(),
  GEMINI_API_KEY: (process.env.GEMINI_API_KEY ?? "").trim(),
  GEMINI_MODEL: (process.env.GEMINI_MODEL ?? "gemini-2.5-flash").trim(),
  GROQ_API_KEY: (process.env.GROQ_API_KEY ?? "").trim(),
  GROQ_MODEL: (process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile").trim(),
  OPENAI_API_KEY: (process.env.OPENAI_API_KEY ?? "").trim(),
  OPENAI_MODEL: (process.env.OPENAI_MODEL ?? "gpt-4o-mini").trim(),
  MCP_PUBLIC_URL: (process.env.MCP_PUBLIC_URL ?? "").trim(),
};

