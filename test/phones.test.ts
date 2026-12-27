/** What is said about a shared phone: each change once, and nothing about emulators or phones that were not picked. */
import { describe, expect, it } from "vitest";
import type { HostDevice } from "../src/devices/host.js";
import { phoneWatch, type PhoneNews } from "../src/devices/phones.js";

const redmi: HostDevice = { id: "r58m", name: "Redmi Note 11", platform: "android", booted: true, usb: true };
const galaxy: HostDevice = { id: "r58n", name: "Galaxy S23", platform: "android", booted: true, usb: true };
const avd: HostDevice = { id: "Pixel_8", name: "Pixel_8", platform: "android", booted: false };
const locked = (d: HostDevice, value = true): HostDevice => ({ ...d, locked: value });

function watch(...picked: HostDevice[]) {
  const news: PhoneNews[] = [];
  const see = phoneWatch(picked, (n) => news.push(n));
  return { see: (...now: HostDevice[]) => (see(now), news.splice(0)) };
}

describe("phoneWatch", () => {
  it("says when a phone is unplugged and when it is back, once each", () => {
    const w = watch(redmi, galaxy, avd);
    expect(w.see(redmi, galaxy)).toEqual([]);
    expect(w.see(galaxy)).toEqual([{ text: "Redmi Note 11 is unplugged. Plug it in again to keep testing.", good: false, away: 1 }]);
    expect(w.see(galaxy)).toEqual([]);
    expect(w.see()).toEqual([{ text: "Galaxy S23 is unplugged. Plug it in again to keep testing.", good: false, away: 2 }]);
    expect(w.see(redmi)).toEqual([{ text: "Redmi Note 11 is back.", good: true, away: 1 }]);
  });

  it("says when its screen is locked and unlocked; how to keep it on, only the first time", () => {
    const w = watch(redmi);
    expect(w.see(locked(redmi))).toEqual([
      { text: "Redmi Note 11 is locked. Unlock it so the agent can use it.", tip: "To keep its screen on while it charges: Developer options → Stay awake.", good: false, away: 0 },
    ]);
    expect(w.see(locked(redmi))).toEqual([]);
    // It does not say: it stays as it was.
    expect(w.see(redmi)).toEqual([]);
    expect(w.see(locked(redmi, false))).toEqual([{ text: "Redmi Note 11 is unlocked.", good: true, away: 0 }]);
    expect(w.see(locked(redmi))).toEqual([{ text: "Redmi Note 11 is locked. Unlock it so the agent can use it.", good: false, away: 0 }]);
  });

  it("a phone plugged in again with its screen locked still has to be unlocked", () => {
    const w = watch(redmi);
    w.see(locked(redmi));
    expect(w.see()).toEqual([{ text: "Redmi Note 11 is unplugged. Plug it in again to keep testing.", good: false, away: 1 }]);
    expect(w.see(locked(redmi))).toEqual([{ text: "Redmi Note 11 is locked. Unlock it so the agent can use it.", good: false, away: 0 }]);
  });

  it("says nothing of emulators, nor of a phone that was not picked", () => {
    const w = watch(avd);
    expect(w.see()).toEqual([]);
    expect(w.see(locked(galaxy))).toEqual([]);
  });
});
