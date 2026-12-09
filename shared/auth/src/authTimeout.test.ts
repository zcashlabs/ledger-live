import { AuthTimeoutError } from "./errors";
import { AUTH_TIMEOUT_MS, withAuthTimeout } from "./authTimeout";

const TOKEN = { accessToken: "token", tokenType: "Bearer" };
const never = () => new Promise<typeof TOKEN>(() => undefined);

function provider({
  authenticate = async () => TOKEN,
  refresh,
}: {
  authenticate?: () => Promise<typeof TOKEN>;
  refresh?: () => Promise<typeof TOKEN>;
} = {}) {
  return {
    brokerId: "lkrp",
    authenticate: jest.fn((_request: { challenge: string }) => authenticate()),
    ...(refresh && { refresh: jest.fn((_request: { token: typeof TOKEN }) => refresh()) }),
  };
}

/** Like LkrpIdentityProvider: its methods read the instance. */
class SessionProvider {
  readonly brokerId = "lkrp";
  private readonly session = TOKEN;
  async authenticate(_request: { challenge: string }) {
    return this.session;
  }
  async refresh(_request: { token: typeof TOKEN }) {
    return this.session;
  }
}

describe("withAuthTimeout", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("should return the token of a sign-in and a renewal that end in time", async () => {
    const wrapped = withAuthTimeout(provider({ refresh: async () => TOKEN }));

    await expect(wrapped.authenticate({ challenge: "c" })).resolves.toBe(TOKEN);
    await expect(wrapped.refresh?.({ token: TOKEN })).resolves.toBe(TOKEN);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    [
      "renewal",
      (wrapped: ReturnType<typeof withAuthTimeout>) => wrapped.refresh?.({ token: TOKEN }),
    ],
    [
      "sign-in",
      (wrapped: ReturnType<typeof withAuthTimeout>) => wrapped.authenticate({ challenge: "c" }),
    ],
  ])("should fail a %s that takes longer than the limit, and warn", async (step, call) => {
    const wrapped = withAuthTimeout(provider({ authenticate: never, refresh: never }));
    const outcome = call(wrapped)?.then(
      () => "resolved",
      (error: unknown) => error,
    );

    await jest.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);

    expect(await outcome).toBeInstanceOf(AuthTimeoutError);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(step));
  });

  it("should not fail a renewal just under the limit", async () => {
    const wrapped = withAuthTimeout(provider({ refresh: never }), 1_000);
    let settled = false;
    void wrapped.refresh?.({ token: TOKEN }).finally(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(999);

    expect(settled).toBe(false);
  });

  it("should pass the provider's own error on", async () => {
    const error = new Error("refresh refused");
    const wrapped = withAuthTimeout(provider({ refresh: () => Promise.reject(error) }));

    await expect(wrapped.refresh?.({ token: TOKEN })).rejects.toBe(error);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("should keep the broker and call methods that read their provider", async () => {
    const wrapped = withAuthTimeout(new SessionProvider());

    expect(wrapped.brokerId).toBe("lkrp");
    await expect(wrapped.authenticate({ challenge: "c" })).resolves.toBe(TOKEN);
    await expect(wrapped.refresh?.({ token: TOKEN })).resolves.toBe(TOKEN);
  });

  it("should add no renewal to a provider without one", () => {
    expect(withAuthTimeout(provider()).refresh).toBeUndefined();
  });
});
