// Lightweight email+password auth.
//  • passwords: bcrypt (bcryptjs).
//  • sessions: a signed (HS256, jose) httpOnly cookie carrying the user id —
//    stateless, no session table, no Docker auth service.
import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { cache } from "react";
import { queryOne, tx } from "@/lib/db";

const COOKIE = "ig_session";
const MAX_AGE = 60 * 60 * 24 * 7; // 7 days
const secureSessionCookie =
  process.env.SESSION_COOKIE_SECURE === "1"
  || (process.env.SESSION_COOKIE_SECURE !== "0" && process.env.NODE_ENV === "production");
const secret = new TextEncoder().encode(
  process.env.SESSION_SECRET ?? "dev-insecure-session-secret-change-me-0123456789",
);

export type UserRole = "USER" | "ADMIN";

export interface SessionUser {
  id: string;
  email: string;
  /** Read from PostgreSQL on every request, never from the cookie. */
  role: UserRole;
  /** True for invited accounts provisioned with a temporary password until changed. */
  mustChangePassword?: boolean;
}

// ---- passwords --------------------------------------------------------------
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

export const hashPassword = (pw: string) => bcrypt.hash(pw, 10);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

/**
 * Validate password length. Allows all characters (including spaces and symbols)
 * without arbitrary composition rules.
 * TODO(security): consider leaked-password checking (e.g. HIBP k-anonymity) and MFA.
 */
export function validatePasswordStrength(pw: string): string | null {
  if (pw.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (pw.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

const TEMP_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%&*";

/** Generate a cryptographically strong temporary password (16 chars, ~96 bits of entropy). */
export function generateTemporaryPassword(length = 16): string {
  const bytes = randomBytes(length * 2);
  let out = "";
  const maxValid = Math.floor(256 / TEMP_PASSWORD_ALPHABET.length) * TEMP_PASSWORD_ALPHABET.length;
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    if (bytes[i] < maxValid) {
      out += TEMP_PASSWORD_ALPHABET[bytes[i] % TEMP_PASSWORD_ALPHABET.length];
    }
  }
  while (out.length < length) {
    const b = randomBytes(1)[0];
    if (b < maxValid) out += TEMP_PASSWORD_ALPHABET[b % TEMP_PASSWORD_ALPHABET.length];
  }
  return out;
}

// ---- session cookie (set/clear only valid in actions & route handlers) -------
export async function createSession(user: Pick<SessionUser, "id" | "email">): Promise<void> {
  const token = await new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret);
  const jar = await cookies();
  jar.set(COOKIE, token, {
    httpOnly: true,
    secure: secureSessionCookie,
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE,
  });
}

export async function destroySession(): Promise<void> {
  (await cookies()).delete(COOKIE);
}

/** Resolve the signed-in user from the session cookie (read-only; safe in RSC). */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret);
    if (!payload.sub) return null;
    return queryOne<SessionUser>(
      `select id, email,
              case when role = 'ADMIN' then 'ADMIN' else 'USER' end as role,
              coalesce(must_change_password, false) as "mustChangePassword"
         from public.users where id = $1`,
      [payload.sub],
    );
  } catch {
    return null;
  }
});

// ---- user records -----------------------------------------------------------
interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  must_change_password: boolean;
}

export function findUserByEmail(email: string) {
  return queryOne<UserRow>(
    `select id, email, password_hash, coalesce(must_change_password, false) as must_change_password
       from public.users where lower(email) = lower($1)`,
    [email],
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type CreateUserResult =
  | { ok: true; user: { id: string; email: string } }
  | { ok: false; reason: "invalid_email" | "exists" };

/** Create a standard USER account atomically (never ADMIN). */
export async function createUserAccount(
  rawEmail: string,
  passwordHash: string,
  mustChangePassword = false,
): Promise<CreateUserResult> {
  const email = rawEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return { ok: false, reason: "invalid_email" };
  return tx(async (client) => {
    const existing = await client.query(`select 1 from public.users where lower(email) = $1`, [email]);
    if (existing.rowCount) return { ok: false, reason: "exists" } as const;
    const created = await client.query<{ id: string; email: string }>(
      `insert into public.users (email, password_hash, role, must_change_password)
       values ($1, $2, 'USER', $3)
       returning id, email`,
      [email, passwordHash, mustChangePassword],
    );
    return { ok: true, user: created.rows[0] } as const;
  });
}
