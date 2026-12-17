/**
 * The stored login as a bearer source: hands out its access token, refreshes
 * it shortly before it expires or after a 401 (once), and saves the rotated
 * tokens. Refresh tokens rotate and the server ends the whole login when a
 * rotated one comes back, so a refresh never runs twice at once, and the
 * file is re-read first in case another pluswithai process refreshed it.
 */
import { ApiError, type BearerSource } from "./client.js";
import type { CredentialStore, Credentials } from "./credentials.js";
import { refreshTokens } from "./oauth.js";

/** Refresh this long before the access token expires. */
export const REFRESH_SKEW_MS = 60_000;
export const LOGIN_EXPIRED_TEXT = "Your login has expired or was revoked.";
export const LOGIN_EXPIRED = `401 ${LOGIN_EXPIRED_TEXT}`;

export interface SessionDeps {
  fetch: typeof fetch;
  now(): number;
  store: CredentialStore;
  /** Waits out a token endpoint's 429 (Retry-After); real time when absent. */
  sleep?(ms: number): Promise<void>;
}

export class LoginSession implements BearerSource {
  private renewing: Promise<boolean> | null = null;
  readonly unauthorized = LOGIN_EXPIRED_TEXT;

  constructor(
    private creds: Credentials,
    private readonly deps: SessionDeps,
  ) {}

  get credentials(): Credentials {
    return this.creds;
  }

  private fresh(c: Credentials): boolean {
    return c.expiresAt - REFRESH_SKEW_MS > this.deps.now();
  }

  async token(): Promise<string> {
    if (!this.fresh(this.creds) && !(await this.renew())) throw new ApiError(LOGIN_EXPIRED, 401, false);
    return this.creds.accessToken;
  }

  renew(): Promise<boolean> {
    this.renewing ??= this.refresh().finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  private async refresh(): Promise<boolean> {
    const onDisk = await this.deps.store.read();
    // Logged out (or into another API) meanwhile: this login is over.
    if (!onDisk || onDisk.apiUrl !== this.creds.apiUrl) return false;
    if (onDisk.refreshToken !== this.creds.refreshToken) {
      // Another process refreshed first: ours was rotated away, its tokens are the live ones.
      this.creds = onDisk;
      if (this.fresh(onDisk)) return true;
    }
    const tokens = await refreshTokens(this.deps.fetch, this.creds.tokenEndpoint, this.creds.clientId, this.creds.refreshToken, this.deps.sleep);
    if (!tokens) return false;
    const now = this.deps.now();
    this.creds = {
      ...this.creds,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: now + tokens.expires_in * 1000,
      scope: tokens.scope,
      savedAt: now,
      // Set by "device connect" after this session started reading.
      ...(onDisk.machineId ? { machineId: onDisk.machineId } : {}),
    };
    await this.deps.store.write(this.creds);
    return true;
  }
}
