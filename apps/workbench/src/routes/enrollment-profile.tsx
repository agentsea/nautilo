import { ApiError } from "@nautilo/api-client/browser";
import { useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { PreAuthShell } from "../components/pre-auth-shell";
import { Button, FieldRow, TextInput } from "../pages/settings/ui";
import { roomPath } from "./room-route";

const PIN_RE = /^\d{6,8}$/;

export interface EnrollmentProfileInput {
  displayName: string;
  pin: string;
}

export function EnrollmentProfile({
  handle,
  onSubmit,
  submitting = false,
  error,
  actions,
}: {
  handle: string;
  onSubmit: (input: EnrollmentProfileInput) => void;
  submitting?: boolean;
  error?: string | null;
  actions?: ReactNode;
}) {
  const [displayName, setDisplayName] = useState("");
  const [pin, setPin] = useState("");
  const [pin2, setPin2] = useState("");
  const [profileErrors, setProfileErrors] = useState<Record<string, string>>({});

  function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const next: Record<string, string> = {};
    const dn = displayName.trim();
    if (dn.length < 1) next.displayName = "Display name is required.";
    if (!PIN_RE.test(pin)) next.pin = "PIN must be 6–8 digits.";
    if (pin !== pin2) next.pin2 = "PINs do not match.";
    setProfileErrors(next);
    if (Object.keys(next).length === 0) onSubmit({ displayName: dn, pin });
  }

  return (
    <PreAuthShell title="Finish your profile" scrim="page">
      <form className="text-left" onSubmit={submit}>
        <p className="text-xs text-foreground-muted">
          Signed in as <span className="font-mono text-foreground">{handle}</span>.
          Choose how you'll appear and set a PIN.
        </p>
        <div className="mt-4 border-t border-border">
          <FieldRow label="Display name" htmlFor="invite-display-name" hint={profileErrors.displayName}>
            <TextInput
              id="invite-display-name"
              value={displayName}
              onChange={setDisplayName}
              autoComplete="name"
            />
          </FieldRow>
          <FieldRow label="New PIN" htmlFor="invite-pin" hint={profileErrors.pin}>
            <TextInput
              id="invite-pin"
              type="password"
              value={pin}
              onChange={setPin}
              autoComplete="new-password"
              inputMode="numeric"
            />
          </FieldRow>
          <FieldRow label="Confirm PIN" htmlFor="invite-pin2" hint={profileErrors.pin2}>
            <TextInput
              id="invite-pin2"
              type="password"
              value={pin2}
              onChange={setPin2}
              autoComplete="new-password"
              inputMode="numeric"
            />
          </FieldRow>
        </div>
        {error && <p className="mt-4 text-sm text-error" role="alert">{error}</p>}
        <div className="mt-6 flex justify-end gap-3">
          {actions}
          <Button type="submit" variant="primary" disabled={submitting}>
            {submitting ? "Setting up your account…" : "Complete setup"}
          </Button>
        </div>
      </form>
    </PreAuthShell>
  );
}

export function EnrollmentRecoveryCodes({
  recoveryCodes,
  landingRoomId,
  onContinue,
}: {
  recoveryCodes: string[];
  landingRoomId: string | null;
  onContinue?: () => void;
}) {
  const navigate = useNavigate();
  return (
    <PreAuthShell title="Welcome to Nautilo!" scrim="page">
      <div className="space-y-4 text-left text-sm text-foreground-muted">
        <p className="rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/10 px-3 py-2 text-xs text-foreground">
          Save these recovery codes somewhere safe. They're shown only once.
        </p>
        <pre className="overflow-x-auto rounded-md border border-border bg-background-element p-3 font-mono text-xs text-foreground">
          {recoveryCodes.join("\n")}
        </pre>
        <Button
          variant="primary"
          onClick={() => {
            onContinue?.();
            void navigate(landingRoomId ? roomPath(landingRoomId) : "/", { replace: true });
          }}
        >
          Continue
        </Button>
      </div>
    </PreAuthShell>
  );
}

export function humanizeApiError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const messages: Record<string, string> = {
      revoked: "This invite has been revoked. Ask for a new link.",
      expired: "This invite has expired. Ask for a new link.",
      used_up: "This invite has no uses left. Ask for a new link.",
      already_completed: "This invite has already been completed.",
      claim_reserved:
        "This owner claim is already linked to another sign-in. Sign out and use the account that started it, or ask an administrator to replace the claim.",
      not_bound: "Your sign-up is not linked to this invite. Start again from the invite link.",
      logto_subject_already_bound:
        "This sign-in already belongs to another Nautilo account. Sign out and use the account created for this invite.",
      target_room_unavailable:
        "The Room selected for this invite is no longer available. Ask an administrator to update the invite.",
      landing_room_unavailable:
        "Nautilo could not find a Room for you. Ask an administrator to create or select one.",
      invite_target_unavailable:
        "The access group selected for this invite is no longer available. Ask an administrator for a new invite.",
      handle_taken: "That handle is already in use. Choose another one.",
      enrollment_paused: "New joins are paused. Please check back later.",
      join_message_required: "Please provide a short message explaining why you want to join.",
      enrollment_review_required: "Your joining request must be approved before you can enter.",
      enrollment_rejected: "Your joining request was declined. Contact the community administrators if you believe this was a mistake.",
    };
    if (messages[err.message]) return messages[err.message];
    if (err.status === 429) return "Too many attempts. Please wait a moment and try again.";
    if (err.status >= 500) return "Something went wrong on our side. Please try again later.";
    if (err.message) return err.message;
  }
  return fallback;
}
