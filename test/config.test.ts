import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_API_URL, DEFAULT_APP_URL, hasApiKey, redact, resolveApiUrl, resolveConfig } from "../src/config.js";
import type { Credentials } from "../src/credentials.js";

const KEY = "pwai_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

describe("resolveConfig", () => {
  it("uses the defaults with only a key", () => {
    expect(resolveConfig({}, { PLUSWITHAI_API_KEY: KEY })).toEqual({
      apiKey: KEY,
      apiUrl: DEFAULT_API_URL,
      appUrl: DEFAULT_APP_URL,
    });
    expect(DEFAULT_API_URL).toBe("https://api.pluswithai.com");
    expect(DEFAULT_APP_URL).toBe("https://pluswithai.com");
  });

  it("env beats defaults, flags beat env; trailing slashes go", () => {
    const env = { PLUSWITHAI_API_KEY: KEY, PLUSWITHAI_API_URL: "https://env-api.example/", PLUSWITHAI_APP_URL: "https://env-app.example" };
    expect(resolveConfig({}, env)).toMatchObject({ apiUrl: "https://env-api.example", appUrl: "https://env-app.example" });
    expect(resolveConfig({ apiUrl: "http://localhost:8787//", appUrl: "http://localhost:3000/" }, env)).toMatchObject({
      apiUrl: "http://localhost:8787",
      appUrl: "http://localhost:3000",
    });
  });

  it("treats an empty URL variable as unset (a CI input left blank)", () => {
    expect(resolveConfig({}, { PLUSWITHAI_API_KEY: KEY, PLUSWITHAI_API_URL: "", PLUSWITHAI_APP_URL: "" })).toMatchObject({
      apiUrl: DEFAULT_API_URL,
      appUrl: DEFAULT_APP_URL,
    });
  });

  it("trims the key (a pasted secret often carries a newline)", () => {
    expect(resolveConfig({}, { PLUSWITHAI_API_KEY: `  ${KEY}\n` }).apiKey).toBe(KEY);
  });

  it("explains a missing key and where to get one", () => {
    expect(() => resolveConfig({}, {})).toThrow(ConfigError);
    expect(() => resolveConfig({}, { PLUSWITHAI_API_KEY: "  " })).toThrow(/the app's API keys page/);
  });

  it("rejects something that is not a Pluswithai key, without echoing it", () => {
    let message = "";
    try {
      resolveConfig({}, { PLUSWITHAI_API_KEY: "ghp_secretvalue" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/pwai_/);
    expect(message).not.toContain("secretvalue");
  });

  it.each([["ftp://x.example"], ["not a url"]])("rejects a bad --api-url %s", (apiUrl) => {
    expect(() => resolveConfig({ apiUrl }, { PLUSWITHAI_API_KEY: KEY })).toThrow(/--api-url/);
  });

  it("rejects a bad --app-url", () => {
    expect(() => resolveConfig({ appUrl: "nope" }, { PLUSWITHAI_API_KEY: KEY })).toThrow(/--app-url/);
  });
});

describe("redact", () => {
  it("replaces the configured key", () => {
    expect(redact(`Bearer ${KEY} failed`, KEY)).toBe("Bearer pwai_… failed");
  });

  it("replaces anything shaped like a key, even another one", () => {
    expect(redact("token pwai_ZZZZZZZZZZZZZZZZZZZZZZZZ and more")).toBe("token pwai_… and more");
  });

  it("leaves ordinary text alone", () => {
    expect(redact("nothing to hide", KEY)).toBe("nothing to hide");
    expect(redact("pwai_ alone")).toBe("pwai_ alone");
  });
});

describe("resolveConfig — the stored login", () => {
  const login = { apiUrl: "http://localhost:8815", accessToken: "pwao_x" } as Credentials;

  it("the key always wins over a login", () => {
    expect(resolveConfig({}, { PLUSWITHAI_API_KEY: KEY }, login)).toEqual({ apiKey: KEY, apiUrl: DEFAULT_API_URL, appUrl: DEFAULT_APP_URL });
  });

  it("without a key, the login and its API", () => {
    expect(resolveConfig({}, {}, login)).toEqual({ apiKey: "", apiUrl: "http://localhost:8815", appUrl: DEFAULT_APP_URL, login });
    expect(resolveConfig({ apiUrl: "http://localhost:8815/" }, {}, login).login).toBe(login);
    expect(resolveConfig({}, { PLUSWITHAI_API_URL: "http://localhost:8815", PLUSWITHAI_API_KEY: " " }, login).login).toBe(login);
  });

  it("another API needs its own login", () => {
    expect(() => resolveConfig({}, { PLUSWITHAI_API_URL: "https://api.pluswithai.com" }, login)).toThrow(
      'You are logged in to http://localhost:8815, not https://api.pluswithai.com. Run "pluswithai login --api-url https://api.pluswithai.com", or set PLUSWITHAI_API_KEY.',
    );
  });

  it("neither: both ways in", () => {
    expect(() => resolveConfig({}, {}, null)).toThrow(/Not logged in\. Run "pluswithai login", or set PLUSWITHAI_API_KEY/);
  });

  it("the login's API: flag, environment, default; hasApiKey ignores blanks", () => {
    expect(resolveApiUrl({ apiUrl: "http://a/" }, { PLUSWITHAI_API_URL: "http://b" })).toBe("http://a");
    expect(resolveApiUrl({}, { PLUSWITHAI_API_URL: "http://b" })).toBe("http://b");
    expect(resolveApiUrl({}, { PLUSWITHAI_API_URL: "" })).toBe(DEFAULT_API_URL);
    expect(() => resolveApiUrl({ apiUrl: "nope" }, {})).toThrow(ConfigError);
    expect(hasApiKey({ PLUSWITHAI_API_KEY: "  " })).toBe(false);
    expect(hasApiKey({ PLUSWITHAI_API_KEY: KEY })).toBe(true);
  });

  it("redacts login tokens too", () => {
    expect(redact("a pwao_ABCDEFGHIJKLMNOPQRST b pwar_ABCDEFGHIJKLMNOPQRST")).toBe("a pwao_… b pwar_…");
  });
});
