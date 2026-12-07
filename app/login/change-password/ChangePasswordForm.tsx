"use client";

import { useActionState, useState } from "react";
import { changePassword, signout, type AuthState } from "../actions";

const initial: AuthState = {};

const NO_AUTOFILL = {
  autoComplete: "new-password",
  spellCheck: false,
  autoCapitalize: "none" as const,
  autoCorrect: "off",
  "data-1p-ignore": true,
  "data-lpignore": true,
  "data-bwignore": true,
} as const;

export default function ChangePasswordForm() {
  const [state, formAction, pending] = useActionState(changePassword, initial);
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="w-full max-w-md">
      <form action={formAction} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="flex items-center justify-between text-xs uppercase tracking-widest text-white/50">
            <span>New password</span>
            <button
              type="button"
              onClick={() => setRevealed((v) => !v)}
              className="text-[10px] normal-case tracking-normal text-white/45 underline hover:text-white/75"
            >
              {revealed ? "Hide" : "Show"}
            </button>
          </span>
          <input
            {...NO_AUTOFILL}
            name="password"
            type={revealed ? "text" : "password"}
            required
            minLength={8}
            placeholder="At least 8 characters"
            className="rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-white outline-none placeholder:text-white/30 focus:border-[var(--ig-primary)]"
          />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="text-xs uppercase tracking-widest text-white/50">Confirm new password</span>
          <input
            {...NO_AUTOFILL}
            name="confirmPassword"
            type={revealed ? "text" : "password"}
            required
            minLength={8}
            placeholder="••••••••"
            className="rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-white outline-none placeholder:text-white/30 focus:border-[var(--ig-primary)]"
          />
        </label>

        {state.error && (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {state.error}
          </p>
        )}

        <button
          type="submit"
          disabled={pending}
          className="mt-2 rounded-xl bg-gradient-to-r from-[var(--ig-primary)] to-[var(--ig-accent)] px-4 py-3 font-semibold text-black transition-transform hover:scale-[1.02] disabled:opacity-60"
        >
          {pending ? "Saving…" : "Save password & enter terminal"}
        </button>
      </form>

      <form action={signout} className="mt-4 text-center">
        <button type="submit" className="text-xs text-white/40 underline hover:text-white/70">
          Sign out
        </button>
      </form>
    </div>
  );
}
