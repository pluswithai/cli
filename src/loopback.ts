/**
 * The machine side of `pluswithai login`: a one-shot HTTP listener on
 * 127.0.0.1 (a random free port) for the browser's redirect, and opening the
 * default browser.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { win32 } from "node:path";
import type { Env } from "./config.js";
import type { CallbackReply, CallbackServer } from "./login.js";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function callbackPage(ok: boolean, message: string): string {
  const title = ok ? "Logged in" : "Login did not finish";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pluswithai CLI: ${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 15vh auto; padding: 0 1rem; color: #111">
<h1 style="font-size: 1.25rem">${title}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

/** Listens on 127.0.0.1, port chosen by the system. */
export async function startCallbackServer(): Promise<CallbackServer> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  return {
    redirectUri,
    wait: (timeoutMs, reply) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        server.on("request", (req, res) => {
          let url: URL;
          let answer: CallbackReply;
          try {
            url = new URL(String(req.url), redirectUri);
            // Favicons and anything else the browser asks for.
            if (url.pathname !== "/callback") {
              res.writeHead(404, { Connection: "close" }).end();
              return;
            }
            answer = reply(url.searchParams);
          } catch {
            // A request this listener cannot read is turned away; the wait goes on.
            res.writeHead(400, { Connection: "close" }).end();
            return;
          }
          const { ok, message, redirect, settle = true } = answer;
          if (redirect) {
            // The server's page for this outcome (e.g. the waitlist): the person sees it as if the CLI were not there.
            res.writeHead(302, { Location: redirect, "Cache-Control": "no-store", Connection: "close" }).end();
          } else {
            res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
            res.end(callbackPage(ok, message));
          }
          if (!settle) return;
          clearTimeout(timer);
          resolve(url.searchParams);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** $BROWSER when set; else open (macOS), the system's URL handler (Windows) or xdg-open. */
export function browserCommand(platform: string, url: string, env: Env): { command: string; args: string[] } {
  if (env.BROWSER) return { command: env.BROWSER, args: [url] };
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") {
    // An absolute program and no shell: nothing in the URL is ever read as a command.
    const root = env.SystemRoot && win32.isAbsolute(env.SystemRoot) ? env.SystemRoot : "C:\\Windows";
    return { command: win32.join(root, "System32", "rundll32.exe"), args: ["url.dll,FileProtocolHandler", url] };
  }
  return { command: "xdg-open", args: [url] };
}

/** True once the opener started; false when it could not (no such command). The browser itself is not awaited. */
export function openBrowser(url: string, platform: string, env: Env, spawn: typeof nodeSpawn = nodeSpawn): Promise<boolean> {
  const { command, args } = browserCommand(platform, url, env);
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}
