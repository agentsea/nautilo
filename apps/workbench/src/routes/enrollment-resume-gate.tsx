import type { CompleteInviteProfileResponse } from "@nautilo/api-client/browser";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useAuth, type AuthAPI } from "../hooks/use-auth";
import { apiClient } from "../lib/api";
import { clearSession as clearInviteSession } from "../lib/invite-redeem-session";
import { Button } from "../pages/settings/ui";
import {
  EnrollmentProfile,
  EnrollmentRecoveryCodes,
  humanizeApiError,
  type EnrollmentProfileInput,
} from "./enrollment-profile";

export function EnrollmentResumeGate({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const subject = auth.session.identity?.sub;
  // A signed-out transition retires the scope even if the same account signs
  // back in. Bearer refresh and completion's whoami update leave it intact.
  const scope = useMemo(() => ({ state: auth.session.state, subject }), [auth.session.state, subject]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [completion, setCompletion] = useState<{
    scope: typeof scope;
    response: CompleteInviteProfileResponse;
  } | null>(null);
  if (completion && completion.scope !== scope) setCompletion(null);

  if (scope.state === "signed-in") {
    if (completion?.scope === scope) {
      return (
        <EnrollmentRecoveryCodes
          recoveryCodes={completion.response.recoveryCodes}
          landingRoomId={completion.response.landingRoomId}
          onContinue={() => setCompletion(null)}
        />
      );
    }
    const enrollment = auth.resumableEnrollment;
    if (enrollment) {
      return (
        <ResumeProfile
          key={JSON.stringify([subject, enrollment.inviteId, enrollment.handle])}
          enrollment={enrollment}
          session={auth.session}
          isCurrent={() => currentScope.current === scope}
          onCompleted={(response) => {
            clearInviteSession();
            // The one-time response stays visible after whoami publishes
            // the completed viewer and drops the resumable enrollment.
            setCompletion({ scope, response });
            void auth.refreshViewer();
          }}
        />
      );
    }
  }
  return <>{children}</>;
}

function ResumeProfile({
  enrollment,
  session,
  isCurrent,
  onCompleted,
}: {
  enrollment: NonNullable<AuthAPI["resumableEnrollment"]>;
  session: AuthAPI["session"];
  isCurrent: () => boolean;
  onCompleted: (response: CompleteInviteProfileResponse) => void;
}) {
  const [pending, setPending] = useState<"setup" | "sign-out" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setPending("sign-out");
    setError(null);
    try {
      await session.signOut();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Sign out failed");
    } finally {
      setPending(null);
    }
  }

  async function complete(input: EnrollmentProfileInput) {
    if (pending !== null) return;
    setPending("setup");
    setError(null);
    try {
      const accessToken = await session.getAccessToken();
      if (!isCurrent()) return;
      if (!accessToken) {
        setError("Could not read your sign-in session. Please try again.");
        return;
      }
      // Acquiring a fresh bearer can race an account switch. If the bearer
      // changed since discovery, confirm that it still owns this enrollment.
      if (apiClient.getCredentialGeneration() !== enrollment.credentialGeneration) {
        const current = await apiClient.getResumableEnrollment(accessToken);
        if (!isCurrent()) return;
        if (apiClient.getToken() !== accessToken || current?.inviteId !== enrollment.inviteId || current.handle !== enrollment.handle) {
          setError("Your sign-in changed. Check which account is signed in and try again.");
          return;
        }
      }
      const result = await apiClient.completeResumedEnrollment(accessToken, {
        inviteId: enrollment.inviteId,
        ...input,
      });
      if (isCurrent()) onCompleted(result);
    } catch (error) {
      setError(humanizeApiError(error, "Could not complete your profile."));
    } finally {
      setPending(null);
    }
  }

  return (
    <EnrollmentProfile
      handle={enrollment.handle}
      onSubmit={(input) => { void complete(input); }}
      submitting={pending === "setup"}
      error={error}
      actions={
        <Button variant="secondary" disabled={pending !== null} onClick={() => void signOut()}>
          {pending === "sign-out" ? "Signing out…" : "Sign out"}
        </Button>
      }
    />
  );
}
