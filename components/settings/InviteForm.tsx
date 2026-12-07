"use client";

import { useActionState } from "react";
import { createInvitation, type InviteState } from "@/app/settings/invite-actions";

const initial: InviteState = {};

export default function InviteForm() {
  const [state, formAction, pending] = useActionState(createInvitation, initial);
  return (
    <form action={formAction} className="mt-6 flex flex-col gap-3 sm:max-w-xl">
      <label className="block">
        <span className="text-sm font-medium text-white/80">Invitee email</span>
        <input
          name="email"
          type="email"
          required
          placeholder="friend@example.com"
          className="mt-1 w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-sm outline-none focus:border-[var(--ig-primary)]"
        />
        <span className="mt-1 block text-xs text-white/40">
          Creates their account and emails them a temporary password. They will be prompted to choose their own password on first sign-in.
        </span>
      </label>
      <button
        type="submit"
        disabled={pending}
        className="self-start rounded-lg bg-[var(--ig-primary)] px-4 py-2 text-sm font-semibold text-black disabled:opacity-60"
      >
        {pending ? "Sending invitation…" : "Send invitation email"}
      </button>
      {state.error && <p className="text-sm text-rose-300">{state.error}</p>}
      {state.sent && state.email && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-100">
          Invitation sent to <span className="font-semibold">{state.email}</span> with a temporary password.
        </div>
      )}
    </form>
  );
}
