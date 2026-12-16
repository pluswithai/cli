/** Which devices are shared: running ones and USB phones only when asked, never nothing. */
import { describe, expect, it } from "vitest";
import { offerable, pickDevices, PickError, pickLines, type PickOpts } from "../src/devices/pick.js";
import type { HostDevice } from "../src/devices/host.js";

const avd: HostDevice = { id: "Pixel_8", name: "Pixel_8", platform: "android", booted: false, avd: "Pixel_8" };
const running: HostDevice = { id: "emulator-5554", name: "Pixel_7", platform: "android", booted: true, avd: "Pixel_7" };
const usb: HostDevice = { id: "R58M", name: "Galaxy", platform: "android", booted: true, usb: true };
const sim: HostDevice = { id: "UDID-1", name: "QA phone", platform: "ios", booted: false, model: "iPhone 16" };
const openSim: HostDevice = { id: "UDID-2", name: "iPhone 15", platform: "ios", booted: true, model: "iPhone 15" };
const ALL = [avd, running, usb, sim, openSim];

function opts(over: Partial<PickOpts> = {}, answers: string[] = []) {
  const log: string[] = [];
  const asked: string[] = [];
  const o: PickOpts = {
    devices: [],
    all: false,
    useOpen: false,
    useUsb: false,
    tty: true,
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    log: (t) => log.push(t),
    ...over,
  };
  return { o, log, asked };
}

describe("offerable", () => {
  it("offers devices that are off; running ones with --use-open; USB phones only with --use-usb", () => {
    expect(offerable(ALL, { useOpen: false, useUsb: false })).toEqual([avd, sim]);
    expect(offerable(ALL, { useOpen: true, useUsb: false })).toEqual([avd, running, sim, openSim]);
    expect(offerable(ALL, { useOpen: false, useUsb: true })).toEqual([avd, usb, sim]);
  });
});

describe("pickDevices", () => {
  it("--all shares the offered devices only", async () => {
    expect(await pickDevices(ALL, opts({ all: true }).o)).toEqual([avd, sim]);
    expect(await pickDevices(ALL, opts({ all: true, useOpen: true, useUsb: true }).o)).toEqual(ALL);
  });

  it("--device shares exactly the named ones, and refuses unknown ids", async () => {
    const named = opts({ devices: ["R58M", "UDID-1"] });
    expect(await pickDevices(ALL, named.o)).toEqual([usb, sim]);
    // A phone on USB is the person's own: they are told the agent sees its whole screen.
    expect(named.log).toEqual(["Shared: Galaxy. The agent sees and controls the whole screen of a shared phone, not only your app. Close personal apps and notifications on it first."]);
    await expect(pickDevices(ALL, opts({ devices: ["nope"] }).o)).rejects.toThrow("Not a device on this computer: nope");
  });

  it("asks in a terminal, by number or all", async () => {
    const { o, log, asked } = opts({}, ["2, 1, 2"]);
    expect(await pickDevices(ALL, o)).toEqual([sim, avd]);
    expect(log).toEqual(["Which devices do you want to share?", "   1. Pixel_8  Android emulator  [Pixel_8]", "   2. QA phone  iOS simulator, iPhone 16  [UDID-1]", "Left out: 2 running (--use-open), 1 on USB (--use-usb)."]);
    expect(asked[0]).toContain('"all"');
    expect(await pickDevices(ALL, opts({}, ["ALL"]).o)).toEqual([avd, sim]);
  });

  it("lists running devices and USB phones when they are offered", () => {
    expect(pickLines([running, usb, openSim])).toEqual([" 1. Pixel_7  Android emulator, running  [emulator-5554]", " 2. Galaxy  Android phone (USB)  [R58M]", " 3. iPhone 15  iOS simulator, running  [UDID-2]"]);
  });

  it("refuses to share nothing", async () => {
    await expect(pickDevices(ALL, opts({}, [""]).o)).rejects.toThrow("No device picked");
    await expect(pickDevices(ALL, opts({}, [" , "]).o)).rejects.toThrow("No device picked");
    await expect(pickDevices(ALL, opts({}, ["3"]).o)).rejects.toThrow('"3" is not a number from the list.');
    await expect(pickDevices(ALL, opts({}, ["x"]).o)).rejects.toThrow(PickError);
    await expect(pickDevices([], opts().o)).rejects.toThrow("No emulator or simulator found");
    await expect(pickDevices([running], opts().o)).rejects.toThrow("No device to share. Left out: 1 running (--use-open).");
    await expect(pickDevices([usb], opts({ all: true }).o)).rejects.toThrow("Left out: 1 on USB (--use-usb).");
    await expect(pickDevices([usb], opts({ all: true, useUsb: true, useOpen: true }).o)).resolves.toEqual([usb]);
  });

  it("needs --device or --all without a terminal", async () => {
    await expect(pickDevices(ALL, opts({ tty: false }).o)).rejects.toThrow("pass --device <id> or --all");
  });

  it("asks without a hint when nothing is left out", async () => {
    const { o, log } = opts({}, ["1"]);
    expect(await pickDevices([avd], o)).toEqual([avd]);
    expect(log).toHaveLength(2);
  });
});
