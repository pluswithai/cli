/**
 * Flags + environment (+ the stored login) → the settings every command
 * needs. An API key only ever comes from the environment, and when it is set
 * it always wins over a login, so CI behaves the same everywhere.
 */
import type { GlobalFlags } from "./args.js";
import type { Credentials } from "./credentials.js";

export const DEFAULT_API_URL = "https://api.pluswithai.com";
export const DEFAULT_APP_URL = "https://pluswithai.com";

export interface Config {
  /** Empty when the stored login authenticates instead. */
  apiKey: string;
  apiUrl: string;
  appUrl: string;
  /** The login `pluswithai login` stored, used when PLUSWITHAI_API_KEY is not set. */
  login?: Credentials;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type Env = Record<string, string | undefined>;

/** localhost, 127.x.x.x or ::1: this computer. */
export const loopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || /^127(\.\d{1,3}){3}$/.test(hostname) || hostname === "[::1]" || hostname === "::1";

function httpUrl(value: string, flag: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${flag} must be an http(s) URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ConfigError(`${flag} must be an http(s) URL.`);
  // The token travels with every request: in clear text only to this computer.
  if (url.protocol === "http:" && !loopbackHost(url.hostname)) throw new ConfigError(`${flag} must be https (http only for localhost).`);
  // Only an address: a user name or password would travel with every request, a query or fragment would break the paths.
  if (url.username || url.password || url.search || url.hash) throw new ConfigError(`${flag} must be a plain address, without a user, password, query or #fragment.`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** The API URL asked for by flag or environment, or undefined when neither names one. */
function askedApiUrl(flags: GlobalFlags, env: Env): string | undefined {
  // `||`, not `??`: a blank variable (an unset CI input) means "default".
  const value = flags.apiUrl ?? (env.PLUSWITHAI_API_URL || undefined);
  return value === undefined ? undefined : httpUrl(value, "--api-url");
}

/** The API a login goes to: flag, then environment, then the default. */
export function resolveApiUrl(flags: GlobalFlags, env: Env): string {
  return askedApiUrl(flags, env) ?? DEFAULT_API_URL;
}

export const hasApiKey = (env: Env): boolean => (env.PLUSWITHAI_API_KEY ?? "").trim() !== "";

export function resolveConfig(flags: GlobalFlags, env: Env, stored: Credentials | null = null): Config {
  const apiKey = (env.PLUSWITHAI_API_KEY ?? "").trim();
  const appUrl = httpUrl(flags.appUrl ?? (env.PLUSWITHAI_APP_URL || DEFAULT_APP_URL), "--app-url");
  if (!apiKey && stored) {
    // Logged in: the login's API unless another is asked for, which needs its own login.
    const apiUrl = askedApiUrl(flags, env) ?? stored.apiUrl;
    if (apiUrl !== stored.apiUrl) {
      throw new ConfigError(`You are logged in to ${stored.apiUrl}, not ${apiUrl}. Run "pluswithai login --api-url ${apiUrl}", or set PLUSWITHAI_API_KEY.`);
    }
    return { apiKey: "", apiUrl, appUrl, login: stored };
  }
  if (!apiKey) {
    throw new ConfigError(
      'Not logged in. Run "pluswithai login", or set PLUSWITHAI_API_KEY to a key from the app\'s API keys page.',
    );
  }
  if (!apiKey.startsWith("pwai_")) {
    throw new ConfigError("PLUSWITHAI_API_KEY does not look like a Pluswithai key (they start with pwai_).");
  }
  return { apiKey, apiUrl: resolveApiUrl(flags, env), appUrl };
}

/** Removes the key — and anything shaped like a Pluswithai key — from text about to be printed. */
export function redact(text: string, key?: string): string {
  const out = key ? text.split(key).join("pwai_…") : text;
  // API keys (pwai_), and the login's access (pwao_) and refresh (pwar_) tokens.
  return out.replace(/\b(pwai|pwao|pwar)_[A-Za-z0-9_-]{16,}/g, "$1_…");
}
