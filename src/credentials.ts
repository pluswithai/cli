/**
 * The login `pluswithai login` keeps on this machine: one JSON file, readable
 * by its owner only (0600 in a 0700 folder). PLUSWITHAI_API_KEY, when set,
 * always wins over it, so CI never depends on this file.
 */
import { join, posix, win32 } from "node:path";
import type { Env } from "./config.js";

export interface Credentials {
  version: 1;
  /** The API this login belongs to. */
  apiUrl: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** Unix ms when the access token expires. */
  expiresAt: number;
  scope: string;
  tokenEndpoint: string;
  /** RFC 7009 endpoint, when the server has one. */
  revocationEndpoint: string | null;
  account: { userId: string; email: string | null };
  savedAt: number;
  /** This machine's identity for "pluswithai device connect" (kept across refreshes). */
  machineId?: string;
}

/**
 * $XDG_CONFIG_HOME/pluswithai, else %APPDATA%\pluswithai on Windows, else
 * ~/.config/pluswithai (macOS too, like gh and most developer CLIs).
 * A relative XDG_CONFIG_HOME is ignored, as the XDG spec says.
 */
export function credentialsPath(env: Env, platform: string, home: string): string {
  const xdg = env.XDG_CONFIG_HOME && (platform === "win32" ? win32 : posix).isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : "";
  const base = xdg || (platform === "win32" ? env.APPDATA || join(home, "AppData", "Roaming") : join(home, ".config"));
  return join(base, "pluswithai", "credentials.json");
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The stored login, or null when the file is missing, unreadable or not one of ours. */
export function parseCredentials(text: string | null): Credentials | null {
  if (text === null) return null;
  let v: Partial<Credentials>;
  try {
    v = JSON.parse(text) as Partial<Credentials>;
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || v.version !== 1) return null;
  const strings = [v.apiUrl, v.clientId, v.accessToken, v.refreshToken, v.tokenEndpoint, v.account?.userId];
  if (!strings.every(isString) || typeof v.expiresAt !== "number") return null;
  return v as Credentials;
}

export interface CredentialStore {
  readonly path: string;
  read(): Promise<Credentials | null>;
  write(credentials: Credentials): Promise<void>;
  /** Deletes the file; false when there was none. */
  remove(): Promise<boolean>;
}

export interface CredentialIo {
  readText(path: string): Promise<string | null>;
  /** Writes a file only its owner can read (0600), its folder 0700. */
  writePrivate(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export function credentialStore(path: string, io: CredentialIo): CredentialStore {
  return {
    path,
    read: async () => parseCredentials(await io.readText(path)),
    write: (credentials) => io.writePrivate(path, `${JSON.stringify(credentials, null, 2)}\n`),
    remove: async () => {
      const existed = await io.exists(path);
      await io.remove(path);
      return existed;
    },
  };
}
