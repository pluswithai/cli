/**
 * The shared phones, as each listing of the devices shows them: said when one is unplugged or its screen is
 * locked, and when it can be used again. Emulators and simulators need none of this: Pluswithai starts them.
 */
import type { HostDevice } from "./host.js";

export interface PhoneNews {
  text: string;
  /** How to keep it from happening again, on a line of its own. */
  tip?: string;
  /** The phone can be used again. */
  good: boolean;
  /** The shared phones that are unplugged now. */
  away: number;
}

type State = "ready" | "locked" | "unplugged";

const STAY_AWAKE = "To keep its screen on while it charges: Developer options → Stay awake.";

/** Takes each listing of the computer's devices and tells what changed on the picked phones since the one before. */
export function phoneWatch(picked: HostDevice[], tell: (news: PhoneNews) => void): (now: HostDevice[]) => void {
  const phones = picked.filter((d) => d.usb).map((d) => ({ id: d.id, name: d.name, state: "ready" as State }));
  let advised = false;
  return (now) => {
    for (const phone of phones) {
      const seen = now.find((d) => d.id === phone.id);
      const before = phone.state;
      // A phone that does not say whether it is locked stays as it was.
      phone.state = !seen ? "unplugged" : (seen.locked ?? before === "locked") ? "locked" : "ready";
      if (phone.state === before) continue;
      const away = phones.filter((p) => p.state === "unplugged").length;
      if (phone.state === "ready") {
        tell({ text: `${phone.name} is ${before === "locked" ? "unlocked" : "back"}.`, good: true, away });
      } else if (phone.state === "locked") {
        // The advice comes once: a phone left alone locks itself every few minutes.
        tell({ text: `${phone.name} is locked. Unlock it so the agent can use it.`, ...(advised ? {} : { tip: STAY_AWAKE }), good: false, away });
        advised = true;
      } else {
        tell({ text: `${phone.name} is unplugged. Plug it in again to keep testing.`, good: false, away });
      }
    }
  };
}
