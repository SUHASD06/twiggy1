import crypto from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import {
  CITY_CENTERS,
  DEFAULT_PROFILE_BUDGET,
  TwiggyError,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
  type UserProfile,
} from "@twiggy/shared";
import { getDb, schema, type UserRow } from "../db/index.js";

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const EVAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function toUserProfile(row: UserRow): UserProfile {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    diet: row.diet as UserProfile["diet"],
    allergens: row.allergens as UserProfile["allergens"],
    budget: row.budget,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
  };
}

async function issueToken(userId: string, label: string, ttlMs: number): Promise<{ token: string; expiresAt: string }> {
  const db = getDb();
  const rawToken = `twg_${crypto.randomBytes(24).toString("base64url")}`;
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);

  await db.insert(schema.apiTokens).values({
    id: `tok_${crypto.randomUUID()}`,
    userId,
    tokenHash,
    label,
    expiresAt,
  });

  return { token: rawToken, expiresAt: expiresAt.toISOString() };
}

export async function signupUser(input: {
  email: string;
  password: string;
  name?: string;
  diet: string;
  allergens?: string[];
  budget?: number;
  city: string;
  address?: string;
  lat?: number;
  lng?: number;
}): Promise<{ token: string; expiresAt: string; user: UserProfile }> {
  const db = getDb();
  const email = input.email.trim().toLowerCase();
  const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  if (existing) {
    throw new TwiggyError("EMAIL_TAKEN", "An account with this email already exists.", 409);
  }

  const city = normalizeCity(input.city);
  const center = CITY_CENTERS[city];
  const diet = normalizeDiet(input.diet);
  const allergens = normalizeAllergens(input.allergens);
  const userId = `usr_${crypto.randomUUID()}`;

  const [created] = await db
    .insert(schema.users)
    .values({
      id: userId,
      email,
      name: input.name?.trim() || email.split("@")[0],
      passwordHash: hashPassword(input.password),
      diet,
      allergens,
      budget: input.budget ?? DEFAULT_PROFILE_BUDGET,
      city,
      address: input.address?.trim() || center.address,
      lat: input.lat ?? center.lat,
      lng: input.lng ?? center.lng,
      isEval: false,
    })
    .returning();

  const { token, expiresAt } = await issueToken(created.id, "signup", TOKEN_TTL_MS);
  return { token, expiresAt, user: toUserProfile(created) };
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<{ token: string; expiresAt: string; user: UserProfile }> {
  const db = getDb();
  const email = input.email.trim().toLowerCase();
  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  if (!user || !verifyPassword(input.password, user.passwordHash)) {
    throw new TwiggyError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
  }

  const { token, expiresAt } = await issueToken(user.id, "login", TOKEN_TTL_MS);
  return { token, expiresAt, user: toUserProfile(user) };
}

/**
 * Issues a fresh isolated user + bearer token for automated evals and MCP tests.
 * Validates city, diet, and allergens; normalizes words like "peanuts" -> "peanut";
 * rejects unknown allergens with INVALID_ALLERGEN; defaults address to city centre.
 */
export async function createEvalToken(input: {
  label?: string;
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
  lat?: number;
  lng?: number;
}): Promise<{ token: string; expiresAt: string; user: UserProfile }> {
  const db = getDb();
  const city = normalizeCity(input.city ?? "Bengaluru");
  const center = CITY_CENTERS[city];
  const diet = normalizeDiet(input.diet ?? "veg");
  const allergens = normalizeAllergens(input.allergens ?? []);
  const userId = `usr_eval_${crypto.randomUUID()}`;
  const email = `${userId}@eval.twiggy.local`;

  const [created] = await db
    .insert(schema.users)
    .values({
      id: userId,
      email,
      name: input.label?.trim() || `Eval (${city}, ${diet})`,
      passwordHash: hashPassword(crypto.randomBytes(16).toString("hex")),
      diet,
      allergens,
      budget: input.budget ?? DEFAULT_PROFILE_BUDGET,
      city,
      address: input.address?.trim() || center.address,
      lat: input.lat ?? center.lat,
      lng: input.lng ?? center.lng,
      isEval: true,
    })
    .returning();

  const { token, expiresAt } = await issueToken(
    created.id,
    input.label?.trim() || "eval-token",
    EVAL_TOKEN_TTL_MS,
  );
  return { token, expiresAt, user: toUserProfile(created) };
}

export async function authenticateBearerToken(rawToken: string | undefined | null): Promise<UserRow> {
  if (!rawToken || !rawToken.trim()) {
    throw new TwiggyError("UNAUTHORIZED", "Missing Bearer token in Authorization header.", 401);
  }
  const db = getDb();
  const tokenHash = hashToken(rawToken.trim());
  const now = new Date();

  const rows = await db
    .select({ user: schema.users })
    .from(schema.apiTokens)
    .innerJoin(schema.users, eq(schema.apiTokens.userId, schema.users.id))
    .where(
      and(
        eq(schema.apiTokens.tokenHash, tokenHash),
        isNull(schema.apiTokens.revokedAt),
        gt(schema.apiTokens.expiresAt, now),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    throw new TwiggyError("UNAUTHORIZED", "Invalid or expired Bearer token.", 401);
  }
  return rows[0].user;
}

export async function updateUserProfile(
  userId: string,
  patch: { diet?: string; allergens?: string[]; budget?: number; city?: string; name?: string },
): Promise<UserProfile> {
  const db = getDb();
  const updateFields: Partial<typeof schema.users.$inferInsert> = {};
  if (patch.name !== undefined && patch.name.trim()) updateFields.name = patch.name.trim();
  if (patch.diet !== undefined) updateFields.diet = normalizeDiet(patch.diet);
  if (patch.allergens !== undefined) updateFields.allergens = normalizeAllergens(patch.allergens);
  if (patch.budget !== undefined) updateFields.budget = patch.budget;
  if (patch.city !== undefined) {
    const city = normalizeCity(patch.city);
    const center = CITY_CENTERS[city];
    updateFields.city = city;
    updateFields.address = center.address;
    updateFields.lat = center.lat;
    updateFields.lng = center.lng;
  }

  const [updated] = await db
    .update(schema.users)
    .set(updateFields)
    .where(eq(schema.users.id, userId))
    .returning();
  if (!updated) throw new TwiggyError("NOT_FOUND", "User not found.", 404);

  // Void any pending confirmation when profile safety/location fields change
  if (patch.diet !== undefined || patch.allergens !== undefined || patch.city !== undefined) {
    await db
      .update(schema.confirmations)
      .set({ voidedAt: new Date() })
      .where(
        and(
          eq(schema.confirmations.userId, userId),
          isNull(schema.confirmations.usedAt),
          isNull(schema.confirmations.voidedAt),
        ),
      );
    await db
      .update(schema.agentConsent)
      .set({
        pendingConfirmationId: null,
        pendingCartHash: null,
        pendingHighValue: false,
        highValueWarned: false,
        updatedAt: new Date(),
      })
      .where(eq(schema.agentConsent.userId, userId));
  }

  return toUserProfile(updated);
}

