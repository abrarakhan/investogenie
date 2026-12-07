import { describe, expect, it } from "vitest";
import { generateTemporaryPassword, validatePasswordStrength } from "@/lib/auth";
import { invitationEmail } from "@/lib/email/invite-template";

describe("temporary password & invitation email", () => {
  it("generates distinct 16-character high-entropy passwords", () => {
    const a = generateTemporaryPassword();
    const b = generateTemporaryPassword();
    expect(a).toHaveLength(16);
    expect(b).toHaveLength(16);
    expect(a).not.toBe(b);
    expect(validatePasswordStrength(a)).toBeNull();
  });

  it("enforces password length bounds without arbitrary composition restrictions", () => {
    expect(validatePasswordStrength("short")).toMatch(/at least 8/);
    expect(validatePasswordStrength("alllowercase")).toBeNull();
    expect(validatePasswordStrength("a".repeat(129))).toMatch(/at most 128/);
  });

  it("escapes HTML in invitation email content", () => {
    const html = invitationEmail({
      loginUrl: "https://example.com/login",
      email: "user+<script>@example.com",
      temporaryPassword: "Ab<12>\"&'3456789",
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;12&gt;&quot;&amp;&#39;");
    expect(html).toContain("https://example.com/login");
  });
});
