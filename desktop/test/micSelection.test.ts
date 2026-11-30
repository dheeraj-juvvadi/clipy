import { describe, expect, it } from "vitest";
import type { AudioOptionsDto } from "../src/lib/bridge";
import { disconnectedMicDeviceId, micDeviceIdForCheck, resolveAudioOptions } from "../src/lib/micSelection";

const usb = { id: "usb", name: "Desk mic", is_default: false };
const builtin = { id: "built-in", name: "Built-in mic", is_default: true };
const preferred: AudioOptionsDto = Object.freeze({
  includeSystemAudio: true, includeMic: true, micDeviceId: usb.id, reduceNoise: true,
});

describe("microphone selection", () => {
  it("falls back for one take and restores the saved device when reconnected", () => {
    // Even a device with the same name has to match the saved id.
    const unplugged = [{ ...usb, id: "other" }, builtin];
    expect(resolveAudioOptions(preferred, unplugged)).toEqual({ ...preferred, micDeviceId: null });
    expect(disconnectedMicDeviceId(preferred, unplugged)).toBe("usb");
    expect(micDeviceIdForCheck(preferred, unplugged)).toBe("built-in");

    const reconnected = [builtin, usb];
    expect(resolveAudioOptions(preferred, reconnected)).toEqual(preferred);
    expect(disconnectedMicDeviceId(preferred, reconnected)).toBeNull();
    expect(micDeviceIdForCheck(preferred, reconnected)).toBe("usb");
  });

  it("records with the system default and names the device for a signal check", () => {
    const automatic = { ...preferred, micDeviceId: null };
    expect(resolveAudioOptions(automatic, [usb, builtin])).toEqual(automatic);
    expect(disconnectedMicDeviceId(automatic, [usb, builtin])).toBeNull();
    expect(micDeviceIdForCheck(automatic, [usb, builtin])).toBe("built-in");
    expect(micDeviceIdForCheck(automatic, [usb])).toBe("usb");
    expect(micDeviceIdForCheck(automatic, [])).toBeNull();
  });

  it("muting the mic clears the recording and signal check device", () => {
    const muted = { ...preferred, includeMic: false };
    expect(resolveAudioOptions(muted, [usb])).toEqual({ ...muted, micDeviceId: null });
    expect(micDeviceIdForCheck(muted, [usb])).toBeNull();
    expect(disconnectedMicDeviceId(muted, [])).toBeNull();
  });
});
