import { createServerFn } from "@tanstack/react-start";

export type ConnectorReadiness = { ready: boolean };

export const getConnectorReadiness = createServerFn({ method: "POST" }).handler(
  async (): Promise<ConnectorReadiness> => {
    // Stream D (S-14): this was an unauthenticated POST with no CSRF check.
    // It returns only a boolean (whether a connector token is present), so
    // nothing sensitive was ever exposed — but a third-party page could
    // trigger it from a victim's browser. Same proven mechanism as
    // `authMiddleware` and the other public POSTs (S-06):
    // `assertSameSiteRequest` allows same-origin / non-browser callers and
    // rejects scripted cross-site requests with 403.
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const { isConnectorTokenReady } = await import("./client.server.ts");
    return { ready: isConnectorTokenReady() };
  },
);
