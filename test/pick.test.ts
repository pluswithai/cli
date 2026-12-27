/** Which devices are shared: running ones only when asked, a phone on USB only when the person picks it, never nothing. */
import { describe, expect, it } from "vitest";
import { offerable, pickChoices, pickDevices, PickError, pickLines, type PickOpts } from "../src/devices/pick.js";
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
  it("without asking: devices that are off; running ones with --use-open; USB phones only with --use-usb", () => {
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
    // The ids that would have worked are in the answer.
    await expect(pickDevices(ALL, opts({ devices: ["nope"] }).o)).rejects.toThrow(
      "Not a device on this computer: nope. Its devices, by id:\n  Pixel_8  Android emulator\n  emulator-5554  Pixel_7  Android emulator\n  R58M  Galaxy  Android phone (USB)\n  UDID-1  QA phone  iOS simulator, iPhone 16\n  UDID-2  iPhone 15  iOS simulator",
    );
    await expect(pickDevices([], opts({ devices: ["nope"] }).o)).rejects.toThrow('Not a device on this computer: nope. Run "pluswithai doctor".');
  });

  it("asks in a terminal, by number or all", async () => {
    const { o, log, asked } = opts({}, ["2, 1, 2"]);
    expect(await pickDevices([avd, running, sim], o)).toEqual([sim, avd]);
    expect(log).toEqual(["Which devices do you want to share?", "   1. Pixel_8  Android emulator  [Pixel_8]", "   2. QA phone  iOS simulator, iPhone 16  [UDID-1]", "Left out: 1 running (--use-open)."]);
    expect(asked).toEqual(['Numbers separated by commas, or "all": ']);
    expect(await pickDevices([avd, running, sim], opts({}, ["ALL"]).o)).toEqual([avd, sim]);
  });

  it("lists a phone on USB without a flag, and shares it when it is picked", async () => {
    const { o, log } = opts({}, ["1"]);
    expect(await pickDevices([usb], o)).toEqual([usb]);
    expect(log.slice(0, 2)).toEqual(["Which devices do you want to share?", "   1. Galaxy  Android phone (USB)  [R58M]"]);
    expect(log.at(-1)).toContain("Shared: Galaxy. The agent sees and controls the whole screen");
  });

  it('"all" never takes a phone on USB unless --use-usb said so', async () => {
    const both = opts({}, ["all"]);
    expect(await pickDevices([avd, usb], both.o)).toEqual([avd]);
    expect(both.asked).toEqual(['Numbers separated by commas, or "all" but the phones on USB: ']);
    expect(await pickDevices([avd, usb], opts({ useUsb: true }, ["all"]).o)).toEqual([avd, usb]);
    const only = opts({}, ["all"]);
    await expect(pickDevices([usb], only.o)).rejects.toThrow('"all" is not a number from the list.');
    expect(only.asked).toEqual(["Numbers separated by commas: "]);
  });

  it("with a checkbox list: nothing picked at first, what is left out said before it, the picked ones shared", async () => {
    const seen: unknown[] = [];
    const { o, log, asked } = opts({
      check: async (question, choices) => {
        seen.push(question, choices);
        return [false, true, false];
      },
    });
    expect(await pickDevices(ALL, o)).toEqual([usb]);
    expect(seen).toEqual([
      "Which devices do you want to share?",
      [
        { label: "Pixel_8", hint: "Android emulator", checked: false },
        { label: "Galaxy", hint: "USB · one agent, sees the whole screen", checked: false },
        { label: "QA phone", hint: "iOS simulator, iPhone 16", checked: false },
      ],
    ]);
    expect(log[0]).toBe("Left out: 2 running (--use-open).");
    expect(log[1]).toContain("Shared: Galaxy.");
    expect(asked).toEqual([]);
    const none = opts({ check: async () => [true] });
    expect(await pickDevices([avd], none.o)).toEqual([avd]);
    expect(none.log).toEqual([]);
  });

  it("the checkbox list tells devices of one name apart", () => {
    const iphone = (id: string, os: string): HostDevice => ({ id, name: "iPhone 16", platform: "ios", booted: id === "C", os });
    expect(pickChoices([{ ...usb, os: "12" }, iphone("A", "18.5"), iphone("B", "26.5"), iphone("C", "26.5"), iphone("D", "26.5")]).map((c) => c.hint)).toEqual([
      "Android 12 · USB · one agent, sees the whole screen",
      "iOS 18.5 simulator",
      "iOS 26.5 simulator  [B]",
      "iOS 26.5 simulator, running",
      "iOS 26.5 simulator  [D]",
    ]);
  });

  it("lists running devices and USB phones when they are offered", () => {
    expect(pickLines([running, usb, openSim])).toEqual([" 1. Pixel_7  Android emulator, running  [emulator-5554]", " 2. Galaxy  Android phone (USB)  [R58M]", " 3. iPhone 15  iOS simulator, running  [UDID-2]"]);
  });

  it("refuses to share nothing", async () => {
    await expect(pickDevices(ALL, opts({}, [""]).o)).rejects.toThrow("No device picked");
    await expect(pickDevices(ALL, opts({}, [" , "]).o)).rejects.toThrow("No device picked");
    await expect(pickDevices(ALL, opts({}, ["4"]).o)).rejects.toThrow('"4" is not a number from the list.');
    await expect(pickDevices(ALL, opts({}, ["x"]).o)).rejects.toThrow(PickError);
    await expect(pickDevices([], opts().o)).rejects.toThrow("No emulator, simulator or phone found");
    await expect(pickDevices([running], opts().o)).rejects.toThrow("No device to share. Left out: 1 running (--use-open).");
    await expect(pickDevices([usb], opts({ all: true }).o)).rejects.toThrow("Left out: 1 on USB (--use-usb).");
    await expect(pickDevices([usb], opts({ all: true, useUsb: true, useOpen: true }).o)).resolves.toEqual([usb]);
  });

  it("needs --device or --all without a terminal", async () => {
    await expect(pickDevices([usb], opts({ tty: false }).o)).rejects.toThrow("No device to share. Left out: 1 on USB (--use-usb).");
    await expect(pickDevices(ALL, opts({ tty: false }).o)).rejects.toThrow("pass --device <id> or --all");
  });

  it("asks without a hint when nothing is left out", async () => {
    const { o, log } = opts({}, ["1"]);
    expect(await pickDevices([avd], o)).toEqual([avd]);
    expect(log).toHaveLength(2);
  });
});
