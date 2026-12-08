import { NextRequest, NextResponse } from "next/server";
import { hashPassword, validatePasswordStrength } from "@/lib/auth";
import { query } from "@/lib/db";
import { getMobileSessionUser } from "@/lib/mobileAuth";
import { allowAuthAttempt, RATE_LIMITS } from "@/lib/rateLimit";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const user = await getMobileSessionUser(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (
    !allowAuthAttempt("password-change", request.headers, RATE_LIMITS.passwordResetPerIp, {
      value: user.email,
      rule: RATE_LIMITS.loginPerEmail,
    })
  ) {
    return NextResponse.json({ error: "Too many attempts. Wait a few minutes and try again." }, { status: 429 });
  }

  const body = await request.json().catch(() => null);
  const password = typeof body?.password === "string" ? body.password : "";
  const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : undefined;
  const pwError = validatePasswordStrength(password);
  if (pwError) {
    return NextResponse.json({ error: pwError }, { status: 400 });
  }
  if (confirmPassword !== undefined && password !== confirmPassword) {
    return NextResponse.json({ error: "The two passwords do not match." }, { status: 400 });
  }

  await query(
    `update public.users set password_hash = $2, must_change_password = false where id = $1`,
    [user.id, await hashPassword(password)],
  );
  return NextResponse.json({
    ok: true,
    user: { id: user.id, email: user.email, mustChangePassword: false },
  });
}
