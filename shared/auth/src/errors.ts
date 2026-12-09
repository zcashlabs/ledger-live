export class AuthProviderMissingError extends Error {
  override name = "AuthProviderMissingError";

  constructor(key?: string) {
    super(
      key === undefined
        ? "The store has no auth middleware: add createAuthMiddleware"
        : `The store has no auth middleware for "${key}": add createAuthMiddleware with this key`,
    );
  }
}

export class AuthTimeoutError extends Error {
  override name = "AuthTimeoutError";

  constructor(step: "renewal" | "sign-in", timeoutMs: number) {
    super(`The token ${step} took longer than ${timeoutMs} ms`);
  }
}
