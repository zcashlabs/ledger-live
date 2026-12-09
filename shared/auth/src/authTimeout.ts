import { AuthTimeoutError } from "./errors";

/** Same budget as wallet-cli's auth requests: a healthy renewal or sign-in takes under a second. */
export const AUTH_TIMEOUT_MS = 10_000;

/** An `@ledgerhq/auth` identity provider, typed structurally so this package needs no SDK. */
export type IdentityProviderShape<AuthParams, RefreshParams, Token> = {
  readonly brokerId: string;
  authenticate(request: AuthParams): Promise<Token>;
  refresh?(request: RefreshParams): Promise<Token>;
};

/** Bounds the provider's sign-in and token renewal, which every request waiting for a token waits for. */
export function withAuthTimeout<AuthParams, RefreshParams, Token>(
  provider: IdentityProviderShape<AuthParams, RefreshParams, Token>,
  timeoutMs = AUTH_TIMEOUT_MS,
): IdentityProviderShape<AuthParams, RefreshParams, Token> {
  const { refresh } = provider;
  return {
    brokerId: provider.brokerId,
    authenticate: request => settleWithin(provider.authenticate(request), "sign-in", timeoutMs),
    ...(refresh && {
      refresh: (request: RefreshParams) =>
        settleWithin(refresh.call(provider, request), "renewal", timeoutMs),
    }),
  };
}

function settleWithin<T>(
  promise: Promise<T>,
  step: "renewal" | "sign-in",
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AuthTimeoutError(step, timeoutMs);
      // AuthSDK drops a renewal error and signs in again, so this is the only trace of it.
      console.warn(error.message);
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
