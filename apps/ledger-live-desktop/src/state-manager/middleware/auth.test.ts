import { AuthSDK } from "@ledgerhq/auth";
import { AUTH_TIMEOUT_MS, AuthTimeoutError } from "@shared/auth";
import { createDesktopAuthMiddleware } from "./auth";

jest.mock("@ledgerhq/auth", () => ({ AuthSDK: jest.fn() }));
jest.mock("@ledgerhq/ledger-key-ring-protocol", () => ({
  LkrpIdentityProvider: jest.fn(() => ({
    brokerId: "lkrp",
    authenticate: jest.fn(() => new Promise(() => undefined)),
    refresh: jest.fn(() => new Promise(() => undefined)),
  })),
}));

const TOKEN = { accessToken: "expired", tokenType: "Bearer" };
const SIGN_IN = { challenge: { json: {}, tlv: "" }, clientId: "client", redirectUri: "https://r" };
type Provider = ConstructorParameters<typeof AuthSDK>[1]["provider"];

function ledgerSyncIdentityProvider(): Provider {
  const middleware = createDesktopAuthMiddleware({
    keycloakClientId: "client",
    keycloakBaseUrl: "https://keycloak",
    keycloakRealm: "realm",
  });
  middleware({ getState: jest.fn(), dispatch: jest.fn() });
  const created = jest.mocked(AuthSDK).mock.calls.at(-1);
  if (created === undefined) throw new Error("The middleware created no AuthSDK");
  return created[1].provider;
}

describe("createDesktopAuthMiddleware", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ["renewal", (provider: Provider) => provider.refresh?.({ token: TOKEN, clientId: "client" })],
    ["sign-in", (provider: Provider) => provider.authenticate(SIGN_IN)],
  ])("should end a stalled %s of the Ledger Sync identity", async (_step, call) => {
    const outcome = call(ledgerSyncIdentityProvider())?.then(
      () => "resolved",
      (error: unknown) => error,
    );

    await jest.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);

    expect(await outcome).toBeInstanceOf(AuthTimeoutError);
  });
});
