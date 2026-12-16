/**
 * The limits of the device host as it ships in assets/mobile-host: the
 * routes it serves, the steps a flow may run, the one app a session drives,
 * and the logs that may leave the device. Tested on the shipped file itself.
 */
import { describe, expect, it } from "vitest";

interface Guard {
  routeKind(method: string, pathname: string): "local" | "relay" | null;
  checkSteps(steps: unknown, opts?: { appId?: string }): { ok: true } | { ok: false; error: string };
  checkFlow(header: Record<string, unknown>, steps: unknown): { ok: boolean; error?: string };
  drivenAppId(input: { personal: boolean; built: string | null; asked?: string }): { appId?: string; error?: string };
  androidAppErrors(input: { app: string; crash?: string; errors?: string; pids?: string[]; lines?: number }): string[];
  iosAppErrorPredicate(appId: string | null, appPath: string | null): string | null;
}

const SHIPPED = "../assets/mobile-host/host-guard.mjs";
const guard = (await import(SHIPPED)) as Guard;

describe("the shipped device host", () => {
  it("serves a closed list of routes; the device list, health check and approvals only to the CLI", () => {
    expect(guard.routeKind("GET", "/health")).toBe("local");
    expect(guard.routeKind("GET", "/devices")).toBe("local");
    expect(guard.routeKind("POST", "/approvals")).toBe("local");
    expect(guard.routeKind("POST", "/s/a/act")).toBe("relay");
    expect(guard.routeKind("GET", "/env")).toBeNull();
    expect(guard.routeKind("POST", "/shell")).toBeNull();
  });

  it("refuses scripts, files outside the session and other apps in a flow", () => {
    expect(guard.checkSteps([{ tapOn: "Ok" }], { appId: "com.shop" })).toEqual({ ok: true });
    expect(guard.checkSteps([{ runScript: "x.js" }]).ok).toBe(false);
    expect(guard.checkSteps([{ takeScreenshot: "/etc/x.png" }]).ok).toBe(false);
    expect(guard.checkSteps(["${x}"]).ok).toBe(false);
    expect(guard.checkSteps([{ launchApp: "com.bank" }], { appId: "com.shop" }).ok).toBe(false);
    expect(guard.checkFlow({ appId: "com.shop", onFlowStart: [{ runScript: "x.js" }] }, [{ tapOn: "Ok" }]).ok).toBe(false);
  });

  it("drives only the app of the build on this computer", () => {
    expect(guard.drivenAppId({ personal: true, built: "com.shop" })).toEqual({ appId: "com.shop" });
    expect(guard.drivenAppId({ personal: true, built: "com.shop", asked: "com.bank" }).appId).toBeUndefined();
    expect(guard.drivenAppId({ personal: true, built: null, asked: "com.bank" }).appId).toBeUndefined();
  });

  it("lets only the tested app's errors leave the device", () => {
    const line = (pid: number, msg: string) => `12-11 10:00:00.123  ${pid}  ${pid} E AndroidRuntime: ${msg}`;
    const crash = [line(41, "FATAL EXCEPTION: main"), line(41, "Process: com.bank, PID: 41"), line(52, "FATAL EXCEPTION: main"), line(52, "Process: com.shop, PID: 52")].join("\n");
    const got = guard.androidAppErrors({ app: "com.shop", crash, errors: line(63, "bank token failed") });
    expect(got).toEqual([line(52, "FATAL EXCEPTION: main"), line(52, "Process: com.shop, PID: 52")]);
    expect(guard.androidAppErrors({ app: "", crash })).toEqual([]);
    expect(guard.iosAppErrorPredicate(null, null)).toBeNull();
    expect(guard.iosAppErrorPredicate("com.shop", "/Sim/Shop.app")).not.toContain("/Containers/Bundle/Application/\"");
  });
});
