import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { MemoryRouter, useLocation } from "react-router-dom";
import { fireEvent } from "@testing-library/react";
import { ApiError, type ResumableEnrollment } from "@nautilo/api-client/browser";

import type { AuthAPI } from "../../src/hooks/use-auth";

const BEARER = "browser-bearer";
const priorGlobals: Record<string, unknown> = {};
let happyWindow: Window;
let root: Root | null = null;
let rootHost: HTMLElement | null = null;
let AuthProvider: (props: { children: ReactNode }) => ReactNode;
let useAuth: () => AuthAPI;
let EnrollmentResumeGate: (props: { children: ReactNode }) => ReactNode;
let observedAuth: AuthAPI | null = null;
let viewerAdmitted = true;
let apiToken: string | null = null;
let credentialGeneration = 0;
let sdkAccessTokenCalls = 0;
let sdkClaimsCalls = 0;
let sdkSignOutCalls = 0;
let sdkBearer: string | null = BEARER;
let sdkSubject = "logto:alice";
let sdkSignOutClearsBearer = true;
let resolveSdkSignOut: (() => void) | null = null;
let readBearerDuringTeardown = false;
let teardownBearer: string | null | undefined;
const sdkState = {
  isAuthenticated: true,
  isLoading: false,
  signIn: async () => undefined,
  signOut: async () => {
    sdkSignOutCalls += 1;
    sdkState.isLoading = true;
    if (resolveSdkSignOut !== null) {
      await new Promise<void>((resolve) => {
        resolveSdkSignOut = resolve;
      });
    }
    if (sdkSignOutClearsBearer) sdkBearer = null;
    sdkState.isLoading = false;
  },
  getAccessToken: async () => {
    sdkAccessTokenCalls += 1;
    return sdkBearer;
  },
  getIdTokenClaims: async () => {
    sdkClaimsCalls += 1;
    return { sub: sdkSubject, name: "Current account" };
  },
};

const findEnrollment = mock(async (_bearer: string): Promise<ResumableEnrollment | null> => null);
const finishEnrollment = mock(async (_bearer: string, _input: { inviteId: string; displayName: string; pin: string }) => ({
  ok: true as const,
  recoveryCodes: ["one-time-recovery-code"],
  landingRoomId: "enrolled-room",
}));

const apiClient = {
  getResumableEnrollment: findEnrollment,
  completeResumedEnrollment: finishEnrollment,
  getToken: () => apiToken,
  getCredentialGeneration: () => credentialGeneration,
  setToken: (token: string | null) => {
    const normalized = token && token.length > 0 ? token : null;
    if (normalized !== apiToken) {
      apiToken = normalized;
      credentialGeneration += 1;
    }
  },
  setTokenProvider: () => undefined,
  setActionCapabilityDenialHandler: () => undefined,
  teardownLiveShadowForegroundAuthorizationSessions: async () => {
    if (readBearerDuringTeardown) {
      teardownBearer = await observedAuth!.session.getAccessToken();
    }
  },
  markPasswordRecoveryCompleted: async () => undefined,
  whoamiConditional: async () => ({
    status: 200 as const,
    etag: "viewer-v1",
    body: {
      sessionUserId: viewerAdmitted ? "user-alice" : null,
      sessionActorId: viewerAdmitted ? "actor-alice" : null,
      userIdentity: "alice@example.test",
      handle: "alice",
      displayName: "Alice",
      externalId: "logto:alice",
      instanceId: "instance-browser",
      mustChangePassword: false,
      groups: [],
      capabilities: [],
      highestRole: "owner",
      features: { office: { enabled: false } },
    },
  }),
};

function Probe() {
  observedAuth = useAuth();
  return <div data-actor={observedAuth.viewer.sessionActorId ?? "guest"} />;
}

function WorkspaceProbe() {
  return <div data-workspace-path={useLocation().pathname} />;
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function waitFor(assertion: () => void): Promise<void> {
  let failure: unknown;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await act(flush);
    try {
      assertion();
      return;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function renderProvider(enrollmentGate = false): Promise<HTMLElement> {
  if (!rootHost) {
    rootHost = happyWindow.document.createElement("div") as unknown as HTMLElement;
    happyWindow.document.body.replaceChildren(rootHost);
    root = createRoot(rootHost);
  }
  await act(async () => {
    root?.render(
      <AuthProvider>
        <Probe />
        {enrollmentGate && (
          <MemoryRouter>
            <EnrollmentResumeGate><WorkspaceProbe /></EnrollmentResumeGate>
          </MemoryRouter>
        )}
      </AuthProvider>,
    );
    await flush();
  });
  return rootHost;
}

beforeAll(async () => {
  happyWindow = new Window({ url: "http://localhost:3201/" });
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "localStorage",
    "sessionStorage",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const) {
    priorGlobals[key] = (globalThis as Record<string, unknown>)[key];
  }
  Object.assign(globalThis, {
    window: happyWindow,
    document: happyWindow.document,
    navigator: happyWindow.navigator,
    HTMLElement: happyWindow.HTMLElement,
    localStorage: happyWindow.localStorage,
    sessionStorage: happyWindow.sessionStorage,
    requestAnimationFrame: happyWindow.requestAnimationFrame.bind(happyWindow),
    cancelAnimationFrame: happyWindow.cancelAnimationFrame.bind(happyWindow),
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mock.module("@logto/react", () => ({
    LogtoProvider: ({ children }: { children: ReactNode }) => children,
    Prompt: { Login: "login", Consent: "consent" },
    useLogto: () => sdkState,
  }));
  mock.module("../../src/lib/desktop", () => ({
    isDesktop: false,
    desktopAPI: null,
  }));
  mock.module("../../src/lib/api", () => ({ apiClient }));
  const auth = await import("../../src/hooks/use-auth");
  AuthProvider = auth.AuthProvider;
  useAuth = auth.useAuth;
  ({ EnrollmentResumeGate } = await import("../../src/routes/enrollment-resume-gate"));
});

beforeEach(() => {
  sdkState.isAuthenticated = true;
  sdkState.isLoading = false;
  sdkAccessTokenCalls = 0;
  sdkClaimsCalls = 0;
  sdkSignOutCalls = 0;
  sdkBearer = BEARER;
  sdkSubject = "logto:alice";
  sdkSignOutClearsBearer = true;
  resolveSdkSignOut = null;
  readBearerDuringTeardown = false;
  teardownBearer = undefined;
  apiToken = null;
  credentialGeneration = 0;
  observedAuth = null;
  viewerAdmitted = true;
  findEnrollment.mockReset();
  findEnrollment.mockImplementation(async () => null);
  finishEnrollment.mockClear();
  happyWindow.localStorage.clear();
  happyWindow.sessionStorage.clear();
});

afterEach(async () => {
  resolveSdkSignOut?.();
  resolveSdkSignOut = null;
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  rootHost = null;
  happyWindow.document.body.replaceChildren();
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const globals = globalThis as Record<string, unknown>;
  for (const [key, value] of Object.entries(priorGlobals)) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
  mock.restore();
});

test("an authenticated SDK busy state keeps the same bearer and viewer identity", async () => {
  await renderProvider();
  await waitFor(() => {
    expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice");
  });
  expect(findEnrollment).not.toHaveBeenCalled();
  const initialCredentialGeneration = observedAuth!.credentialGeneration;
  const initialViewerGeneration = observedAuth!.viewerGeneration;
  const accessCallsBeforeBusy = sdkAccessTokenCalls;

  sdkState.isLoading = true;
  await renderProvider();
  let acquired: string | null = null;
  await act(async () => {
    acquired = await observedAuth!.session.getAccessToken();
    await flush();
  });

  expect(acquired).toBe(BEARER);
  expect(apiToken).toBe(BEARER);
  expect(sdkAccessTokenCalls).toBe(accessCallsBeforeBusy + 1);
  expect(observedAuth?.credentialGeneration).toBe(initialCredentialGeneration);
  expect(observedAuth?.viewerGeneration).toBe(initialViewerGeneration);
  expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice");
});

test("an unauthenticated initial callback does not call token SDK methods", async () => {
  sdkState.isAuthenticated = false;
  sdkState.isLoading = true;
  await renderProvider();
  await act(async () => {
    await flush();
    await flush();
  });

  expect(sdkAccessTokenCalls).toBe(0);
  expect(sdkClaimsCalls).toBe(0);
  expect(apiToken).toBeNull();
  expect(observedAuth?.viewer.sessionActorId).toBeNull();
});

test("a pending sign-out blocks concurrent bearer reacquisition", async () => {
  await renderProvider();
  await waitFor(() => {
    expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice");
  });
  readBearerDuringTeardown = true;
  resolveSdkSignOut = () => undefined;
  let signOut!: Promise<void>;
  await act(async () => {
    signOut = observedAuth!.session.signOut();
    await flush();
  });
  await waitFor(() => expect(sdkSignOutCalls).toBe(1));
  expect(teardownBearer).toBe(BEARER);
  const accessCallsBeforeConcurrentRead = sdkAccessTokenCalls;

  let concurrentBearer: string | null = BEARER;
  await act(async () => {
    concurrentBearer = await observedAuth!.session.getAccessToken();
    await flush();
  });
  expect(concurrentBearer).toBeNull();
  expect(sdkAccessTokenCalls).toBe(accessCallsBeforeConcurrentRead);

  await act(async () => {
    resolveSdkSignOut?.();
    resolveSdkSignOut = null;
    await signOut;
  });
  const accessCallsAfterSignOut = sdkAccessTokenCalls;
  let bearerAfterSignOut: string | null = BEARER;
  await act(async () => {
    bearerAfterSignOut = await observedAuth!.session.getAccessToken();
    await flush();
  });
  expect(bearerAfterSignOut).toBeNull();
  expect(sdkAccessTokenCalls).toBe(accessCallsAfterSignOut + 1);
});

test("a swallowed sign-out failure releases the bearer fence for retry", async () => {
  await renderProvider();
  await waitFor(() => {
    expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice");
  });
  sdkSignOutClearsBearer = false;

  await act(async () => {
    await observedAuth!.session.signOut();
    await flush();
  });
  expect(sdkSignOutCalls).toBe(1);
  const accessCallsAfterSignOut = sdkAccessTokenCalls;

  let recoveredBearer: string | null = null;
  await act(async () => {
    recoveredBearer = await observedAuth!.session.getAccessToken();
    await flush();
  });
  expect(recoveredBearer).toBe(BEARER);
  expect(sdkAccessTokenCalls).toBe(accessCallsAfterSignOut + 1);
});

async function submitEnrollmentProfile(host: HTMLElement): Promise<void> {
  const { default: userEvent } = await import("@testing-library/user-event");
  const user = userEvent.setup({ document: happyWindow.document as unknown as Document });
  await user.type(host.querySelector("#invite-display-name")!, "Alice");
  await user.type(host.querySelector("#invite-pin")!, "847291");
  await user.type(host.querySelector("#invite-pin2")!, "847291");
  await act(async () => {
    fireEvent.submit(host.querySelector("form")!);
  });
}

test("ordinary sign-in resumes approved setup without an invite handoff", async () => {
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "approved-invite", handle: "alice" });
  finishEnrollment.mockImplementationOnce(async () => {
    viewerAdmitted = true;
    return {
      ok: true,
      recoveryCodes: ["one-time-recovery-code"],
      landingRoomId: "enrolled-room",
    };
  });

  const host = await renderProvider(true);
  await waitFor(() => {
    expect(host.textContent).toContain("Finish your profile");
    expect(host.textContent).toContain("Signed in as alice.");
  });
  expect(findEnrollment).toHaveBeenCalledWith(BEARER);
  expect(sdkSignOutCalls).toBe(0);
  expect(host.querySelector("[data-workspace-path]")).toBeNull();

  await submitEnrollmentProfile(host);
  await waitFor(() => {
    expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice");
    expect(host.textContent).toContain("one-time-recovery-code");
  });
  expect(finishEnrollment).toHaveBeenCalledWith(BEARER, {
    inviteId: "approved-invite",
    displayName: "Alice",
    pin: "847291",
  });
  expect(findEnrollment).toHaveBeenCalledTimes(1);

  sdkBearer = "refreshed-alice-bearer";
  await act(async () => observedAuth?.refreshViewer());
  expect(host.textContent).toContain("one-time-recovery-code");

  await act(async () => {
    fireEvent.click(Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Continue",
    )!);
  });
  expect(host.querySelector('[data-workspace-path="/rooms/enrolled-room"]')).not.toBeNull();
  expect(host.textContent).not.toContain("one-time-recovery-code");
});

test("ineligible stale sessions retain automatic sign-out", async () => {
  viewerAdmitted = false;
  await renderProvider();
  await waitFor(() => expect(sdkSignOutCalls).toBe(1));
  expect(findEnrollment).toHaveBeenCalledWith(BEARER);
  expect(observedAuth?.resumableEnrollment).toBeNull();
});

test("a failed resume lookup keeps the session available for retry", async () => {
  await renderProvider();
  await waitFor(() => expect(observedAuth?.viewer.sessionActorId).toBe("actor-alice"));
  sdkBearer = "different-account-bearer";
  viewerAdmitted = false;
  findEnrollment.mockRejectedValue(new Error("network unavailable"));
  await act(async () => observedAuth?.refreshViewer());
  expect(findEnrollment).toHaveBeenCalledWith("different-account-bearer");
  expect(sdkSignOutCalls).toBe(0);
  expect(observedAuth?.viewer.sessionActorId).toBeNull();

  const enrollment = { inviteId: "approved-invite", handle: "alice" };
  findEnrollment.mockResolvedValue(enrollment);
  await act(async () => observedAuth?.refreshViewer());
  expect(observedAuth?.resumableEnrollment).toMatchObject(enrollment);
  expect(sdkSignOutCalls).toBe(0);
});

test.each(["pending", "shown"] as const)("switching accounts discards %s recovery codes", async (phase) => {
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "approved-invite", handle: "alice" });
  const reply = { ok: true as const, recoveryCodes: ["alice-private-code"], landingRoomId: "alice-room" };
  let releaseReply!: (value: typeof reply) => void;
  finishEnrollment.mockImplementationOnce(() => new Promise((resolve) => {
    releaseReply = resolve;
  }));

  const host = await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Finish your profile"));
  await submitEnrollmentProfile(host);
  expect(finishEnrollment).toHaveBeenCalledTimes(1);

  if (phase === "shown") {
    viewerAdmitted = true;
    await act(async () => { releaseReply(reply); });
    await waitFor(() => expect(host.textContent).toContain("alice-private-code"));
  }

  sdkState.isAuthenticated = false;
  sdkBearer = null;
  await renderProvider(true);
  await waitFor(() => expect(observedAuth?.session.state).toBe("signed-out"));

  sdkState.isAuthenticated = true;
  sdkBearer = "bob-bearer";
  sdkSubject = "logto:bob";
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "bob-invite", handle: "bob" });
  await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Signed in as bob."));

  if (phase === "pending") {
    await act(async () => { releaseReply(reply); });
  }

  expect(host.textContent).not.toContain("alice-private-code");
  expect(host.querySelector<HTMLInputElement>("#invite-display-name")?.value).toBe("");
  expect(host.querySelector<HTMLInputElement>("#invite-pin")?.value).toBe("");
  expect(host.textContent).not.toContain("Setting up your account");
});

test("profile submission rechecks enrollment ownership after acquiring a different bearer", async () => {
  viewerAdmitted = false;
  findEnrollment.mockImplementation(async (bearer) => ({
    inviteId: "shared-invite",
    handle: bearer === BEARER ? "alice" : "bob",
  }));
  const host = await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Signed in as alice."));

  sdkBearer = "bob-bearer";
  await submitEnrollmentProfile(host);

  await waitFor(() => expect(findEnrollment).toHaveBeenCalledWith("bob-bearer"));
  expect(finishEnrollment).not.toHaveBeenCalled();
});

test.each(["withdrawn", "replaced"] as const)("a %s enrollment is rediscovered after a definitive completion denial", async (change) => {
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "old-invite", handle: "alice" });
  finishEnrollment.mockImplementationOnce(async () => {
    findEnrollment.mockResolvedValue(change === "withdrawn" ? null : { inviteId: "new-invite", handle: "alice" });
    throw new ApiError(404, "not_found");
  });
  const host = await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Finish your profile"));

  await submitEnrollmentProfile(host);

  await waitFor(() => {
    expect(observedAuth?.resumableEnrollment?.inviteId ?? null).toBe(change === "withdrawn" ? null : "new-invite");
  });
  expect(findEnrollment).toHaveBeenCalledTimes(2);
  expect(finishEnrollment).toHaveBeenCalledTimes(1);

  if (change === "withdrawn") {
    expect(host.querySelector("form")).toBeNull();
  } else {
    expect(host.querySelector<HTMLInputElement>("#invite-display-name")?.value).toBe("");
    await submitEnrollmentProfile(host);
    expect(finishEnrollment).toHaveBeenLastCalledWith(BEARER, {
      inviteId: "new-invite",
      displayName: "Alice",
      pin: "847291",
    });
  }
});

test("a previous account's profile is hidden during discovery for a different bearer", async () => {
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "shared-invite", handle: "alice" });
  const host = await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Signed in as alice."));

  let releaseLookup!: (candidate: ResumableEnrollment) => void;
  findEnrollment.mockImplementation(() => new Promise((resolve) => {
    releaseLookup = resolve;
  }));
  sdkBearer = "bob-bearer";
  await act(async () => { void observedAuth?.refreshViewer(); });
  await waitFor(() => expect(findEnrollment).toHaveBeenCalledWith("bob-bearer"));
  expect(host.textContent).not.toContain("Signed in as alice.");
  expect(host.querySelector("form")).toBeNull();

  await act(async () => { releaseLookup({ inviteId: "shared-invite", handle: "bob" }); });
  await waitFor(() => expect(host.textContent).toContain("Signed in as bob."));
});

test("a transient completion failure leaves the confirmed profile available to retry", async () => {
  viewerAdmitted = false;
  findEnrollment.mockResolvedValue({ inviteId: "approved-invite", handle: "alice" });
  finishEnrollment.mockRejectedValueOnce(new ApiError(503, "unavailable"));
  const host = await renderProvider(true);
  await waitFor(() => expect(host.textContent).toContain("Finish your profile"));

  await submitEnrollmentProfile(host);
  await waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("Please try again"));

  expect(findEnrollment).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLInputElement>("#invite-display-name")?.value).toBe("Alice");
  await act(async () => { fireEvent.submit(host.querySelector("form")!); });
  expect(finishEnrollment).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("one-time-recovery-code");
});
