"use server";

import { randomBytes } from "node:crypto";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { generateTemporaryPassword, hashPassword } from "@/lib/auth";
import { requireAdminAction } from "@/lib/authz";
import { tenantQueryOne, tx } from "@/lib/db";
import { invitationEmail } from "@/lib/email/invite-template";
import { sendEmail, sendEmailWithConfig, type SMTPConfig } from "@/lib/email/nodemailer-service";
import { INVITE_TTL_HOURS, normalizeInviteEmail, revokeInvitation } from "@/lib/invitations";
import { hashToken } from "@/lib/passwordResetTokens";

export interface InviteState {
  sent?: boolean;
  email?: string | null;
  error?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function resolveAdminSmtp(adminId: string): Promise<SMTPConfig | null> {
  const creds = await tenantQueryOne<{
    smtp_host: string | null;
    smtp_port: number | null;
    smtp_user: string | null;
    smtp_password_encrypted: string | null;
  }>(
    adminId,
    `select smtp_host, smtp_port, smtp_user, smtp_password_encrypted
       from public.user_credentials where user_id = $1`,
    [adminId],
  );
  if (!creds?.smtp_host || !creds.smtp_user || !creds.smtp_password_encrypted) return null;
  const { decryptCredential } = await import("@/lib/crypto/credentials");
  return {
    host: creds.smtp_host,
    port: creds.smtp_port || 587,
    user: creds.smtp_user,
    password: decryptCredential(creds.smtp_password_encrypted),
  };
}

/**
 * Admin only. Creates a USER account with a cryptographically random temporary
 * password (must_change_password = true) and emails sign-in details to the invitee.
 * Account creation is rolled back if email delivery fails.
 */
export async function createInvitation(_prev: InviteState, formData: FormData): Promise<InviteState> {
  let admin;
  try {
    admin = await requireAdminAction();
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Not allowed." };
  }

  const email = normalizeInviteEmail(String(formData.get("email") ?? ""));
  if (!email || !EMAIL_RE.test(email)) {
    return { error: "Enter a valid invitee email address." };
  }

  const smtp = await resolveAdminSmtp(admin.id);
  const hasEnvSmtp = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  if (!smtp && !hasEnvSmtp) {
    return { error: "Configure SMTP settings above before sending invitation emails." };
  }

  const requestHeaders = await headers();
  const configured = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "");
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
  const protocol = requestHeaders.get("x-forwarded-proto") ?? (process.env.NODE_ENV === "production" ? "https" : "http");
  const base = configured || (host ? `${protocol}://${host}` : "http://localhost:3000");
  const loginUrl = `${base}/login`;

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  try {
    await tx(async (client) => {
      const existing = await client.query(`select 1 from public.users where lower(email) = $1`, [email]);
      if (existing.rowCount) {
        throw new Error("An account with that email already exists.");
      }

      const created = await client.query<{ id: string }>(
        `insert into public.users (email, password_hash, role, must_change_password)
         values ($1, $2, 'USER', true)
         returning id`,
        [email, passwordHash],
      );
      const userId = created.rows[0].id;

      // Record an audit row in user_invitations (already provisioned & consumed).
      const auditToken = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + INVITE_TTL_HOURS * 3_600_000);
      await client.query(
        `insert into public.user_invitations (token_hash, email, created_by, expires_at, used_at, used_by)
         values ($1, $2, $3, $4, now(), $5)`,
        [hashToken(auditToken), email, admin.id, expiresAt, userId],
      );

      const message = {
        to: email,
        subject: "Your InvestoGenie account & temporary password",
        html: invitationEmail({ loginUrl, email, temporaryPassword }),
      };

      if (smtp) {
        await sendEmailWithConfig(smtp, message);
      } else {
        await sendEmail(message);
      }
    });

    revalidatePath("/settings");
    return { sent: true, email };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Could not send the invitation email.";
    // Never log temporaryPassword or sensitive payloads.
    console.error("[invite] failed to send invitation:", msg);
    return { error: msg };
  }
}

export async function revokeInvitationAction(formData: FormData): Promise<void> {
  await requireAdminAction();
  await revokeInvitation(String(formData.get("id") ?? ""));
  revalidatePath("/settings");
}
