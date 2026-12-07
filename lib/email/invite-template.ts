function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Inline-styled HTML invitation email carrying the user's temporary password. */
export function invitationEmail(params: {
  loginUrl: string;
  email: string;
  temporaryPassword: string;
}): string {
  const safeUrl = escapeHtml(params.loginUrl);
  const safeEmail = escapeHtml(params.email);
  const safePassword = escapeHtml(params.temporaryPassword);
  return `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#05070d;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#0c1018;border:1px solid #1e2634;border-radius:16px;padding:32px;">
      <div style="font-size:20px;font-weight:800;color:#ffffff;margin-bottom:24px;">
        Investo<span style="color:#22d3ee;">Genie</span>
      </div>
      <h1 style="font-size:18px;color:#ffffff;margin:0 0 12px;">You&apos;re invited to InvestoGenie</h1>
      <p style="font-size:14px;line-height:1.6;color:#94a3b8;margin:0 0 20px;">
        An account has been created for you. Sign in using the email and temporary password below —
        you&apos;ll be asked to choose your own password right after signing in.
      </p>
      <div style="background:#05070d;border:1px solid #1e2634;border-radius:10px;padding:16px;margin:0 0 24px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#64748b;margin-bottom:4px;">Email</div>
        <div style="font-size:14px;color:#e2e8f0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;margin-bottom:14px;">${safeEmail}</div>
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#64748b;margin-bottom:4px;">Temporary password</div>
        <div style="font-size:16px;font-weight:700;color:#22d3ee;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.04em;">${safePassword}</div>
      </div>
      <a href="${safeUrl}"
         style="display:inline-block;background:#22d3ee;color:#05070d;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:10px;">
        Sign in to InvestoGenie
      </a>
      <p style="font-size:12px;line-height:1.6;color:#64748b;margin:24px 0 0;">
        If the button does not work, open this link in your browser:<br>
        <span style="color:#94a3b8;word-break:break-all;">${safeUrl}</span>
      </p>
    </div>
  </body>
</html>`;
}
