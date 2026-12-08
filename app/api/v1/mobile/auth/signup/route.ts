import { NextRequest, NextResponse } from "next/server";
import { createUserAccount, hashPassword, validatePasswordStrength } from "@/lib/auth";
import { createMobileSession } from "@/lib/mobileAuth";
import { allowAuthAttempt, RATE_LIMITS } from "@/lib/rateLimit";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  if (!allowAuthAttempt("signup", request.headers, RATE_LIMITS.signupPerIp)) {
    return NextResponse.json({ error: "Too many attempts. Wait a few minutes and try again." }, { status: 429 });
  }
  const body = await request.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : undefined;
  const deviceName = typeof body?.deviceName === "string" ? body.deviceName.trim() : undefined;

  if (!email || !password) {
    return NextResponse.json({ error: "Email and password are required." }, { status: 400 });
  }
  const pwError = validatePasswordStrength(password);
  if (pwError) {
    return NextResponse.json({ error: pwError }, { status: 400 });
  }
  if (confirmPassword !== undefined && password !== confirmPassword) {
    return NextResponse.json({ error: "The two passwords do not match." }, { status: 400 });
  }

  const created = await createUserAccount(email, await hashPassword(password), false);
  if (!created.ok) {
    return NextResponse.json(
      {
        error:
          created.reason === "exists"
            ? "An account with that email already exists. Try signing in instead."
            : "Enter a valid email address.",
      },
      { status: created.reason === "exists" ? 409 : 400 },
    );
  }

  const session = await createMobileSession(created.user.id, deviceName);
  return NextResponse.json(
    {
      ...session,
      user: {
        id: created.user.id,
        email: created.user.email,
        mustChangePassword: false,
      },
    },
    { status: 201 },
  );
}
