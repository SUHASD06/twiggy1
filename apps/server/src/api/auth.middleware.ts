import type { NextFunction, Request, Response } from "express";
import { TwiggyError } from "@twiggy/shared";
import type { UserRow } from "../db/schema.js";
import { authenticateBearerToken } from "../services/auth.service.js";

export interface AuthenticatedRequest extends Request {
  user?: UserRow;
  bearerToken?: string;
}

export function extractBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (header) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) return match[1].trim();
  }
  // Support SSE EventSource query param ?token=...
  if (typeof req.query.token === "string" && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const token = extractBearer(req);
    const user = await authenticateBearerToken(token);
    req.user = user;
    req.bearerToken = token ?? undefined;
    next();
  } catch (err) {
    if (err instanceof TwiggyError) {
      res.status(err.statusCode).json(err.toJSON());
      return;
    }
    res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Unauthorized." },
    });
  }
}

