import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../src/proc.js";
import { FAKE_FFMPEG } from "./fakeTools.js";
import {
  avfoundationScreens,
  defaultSinkMonitor,
  decodeXpropString,
  listMicrophones,
  listSources,
  listSystemAudioSources,
  parseAvfoundationDevices,
  parseClientList,
  parseDshowAudioDevices,
  parsePactlMonitors,
  parsePactlSources,
  parseProbedScreenSize,
  parseScreensLine,
  parseSourceId,
  parseWindowGeometry,
  parseWindowProps,
  parseXdpyinfoSize,
  parseXrandrMonitors,
  pickAvfoundationMicrophone,
  primaryFirst,
  deviceIndexFor,
} from "../src/sources.js";

const XRANDR = `Monitors: 2
 0: +eDP-1 1920/344x1080/194+0+0  eDP-1
 1: +*HDMI-1 2560/597x1440/336+1920+0  HDMI-1
`;

const AVFOUNDATION = `[AVFoundation indev @ 0x7fb8a2c04a40] AVFoundation video devices:
[AVFoundation indev @ 0x7fb8a2c04a40] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7fb8a2c04a40] [1] OBS Virtual Camera
[AVFoundation indev @ 0x7fb8a2c04a40] [2] Capture screen 0
[AVFoundation indev @ 0x7fb8a2c04a40] [3] Capture screen 1
[AVFoundation indev @ 0x7fb8a2c04a40] AVFoundation audio devices:
[AVFoundation indev @ 0x7fb8a2c04a40] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x7fb8a2c04a40] [1] ZoomAudioDevice
: Input/output error
`;

const DSHOW_NEW = `[dshow @ 0000020b8f6f5a40] "Integrated Camera" (video)
[dshow @ 0000020b8f6f5a40]   Alternative name "@device_pnp_\\\\?\\usb#vid_04f2"
[dshow @ 0000020b8f6f5a40] "Microphone Array (Realtek(R) Audio)" (audio)
[dshow @ 0000020b8f6f5a40]   Alternative name "@device_cm_{33D9A762}\\wave_{A1B2}"
[dshow @ 0000020b8f6f5a40] "Headset (Jabra Evolve2 65)" (audio)
dummy: Immediate exit requested
`;

const DSHOW_LEGACY = `[dshow @ 000001] DirectShow video devices (some may be both video and audio devices)
[dshow @ 000001]  "Integrated Camera"
[dshow @ 000001]     Alternative name "@device_pnp_x"
[dshow @ 000001] DirectShow audio devices
[dshow @ 000001]  "Microphone (USB Audio)"
[dshow @ 000001]     Alternative name "@device_cm_y"
`;

/** Screen.AllScreens as the PowerShell helper prints it: the main display is not listed first. */
const WINDOWS_SCREENS =
  'S [{"name":"\\\\\\\\.\\\\DISPLAY2","x":-1920,"y":0,"width":1920,"height":1080,"primary":false},' +
  '{"name":"\\\\\\\\.\\\\DISPLAY1","x":0,"y":0,"width":2560,"height":1440,"primary":true},' +
  '{"name":"\\\\\\\\.\\\\DISPLAY3","x":2560,"y":0,"width":1920,"height":1080,"primary":false}]';

describe("Linux parsers", () => {
  it("reads monitors and the primary flag from xrandr", () => {
    expect(parseXrandrMonitors(XRANDR)).toEqual([
      { name: "eDP-1", primary: false, x: 0, y: 0, width: 1920, height: 1080 },
      { name: "HDMI-1", primary: true, x: 1920, y: 0, width: 2560, height: 1440 },
    ]);
  });

  it("reads monitors positioned left of or above the primary display", () => {
    expect(
      parseXrandrMonitors(`Monitors: 3
 0: +*eDP-1 1920/344x1080/194+0+0 eDP-1
 1: +HDMI-1 1920/520x1080/320-1920+0 HDMI-1
 2: +DP-1 1920/520x1080/320+0-1080 DP-1
`),
    ).toEqual([
      { name: "eDP-1", primary: true, x: 0, y: 0, width: 1920, height: 1080 },
      { name: "HDMI-1", primary: false, x: -1920, y: 0, width: 1920, height: 1080 },
      { name: "DP-1", primary: false, x: 0, y: -1080, width: 1920, height: 1080 },
    ]);
  });

  it("puts the primary monitor first, so display:0 is the main one", () => {
    expect(primaryFirst(parseXrandrMonitors(XRANDR)).map((s) => s.name)).toEqual(["HDMI-1", "eDP-1"]);
  });

  it("reads the screen size from xdpyinfo and from ffmpeg's probe", () => {
    expect(parseXdpyinfoSize("screen #0:\n  dimensions:    1280x720 pixels (339x191 millimeters)\n")).toEqual({ width: 1280, height: 720 });
    expect(parseXdpyinfoSize("nothing")).toBeNull();
    expect(
      parseProbedScreenSize("Input #0, x11grab, from ':99':\n  Stream #0:0: Video: rawvideo (BGR[0] / 0x524742), bgr0, 1280x720, 30 fps"),
    ).toEqual({ width: 1280, height: 720 });
  });

  it("reads windows from xprop and xwininfo", () => {
    expect(parseClientList("_NET_CLIENT_LIST(WINDOW): window id # 0x1a00003, 0x2200007")).toEqual([0x1a00003, 0x2200007]);
    const g = parseWindowGeometry(
      "xwininfo: Window id: 0x1a00003 \"Term\"\n  Absolute upper-left X:  10\n  Absolute upper-left Y:  -4\n  Width: 800\n  Height: 600\n  Map State: IsViewable\n",
    );
    expect(g).toEqual({ x: 10, y: -4, width: 800, height: 600, viewable: true });
    expect(parseWindowProps('_NET_WM_NAME(UTF8_STRING) = "say \\"hi\\""\nWM_CLASS(STRING) = "xterm", "XTerm"')).toEqual({ title: 'say "hi"', app: "XTerm" });
    expect(parseWindowProps('_NET_WM_NAME(UTF8_STRING) = ""\nWM_NAME(STRING) = "Real Title"\nWM_CLASS(STRING) = "xterm", "XTerm"')).toEqual({ title: "Real Title", app: "XTerm" });
    expect(parseWindowProps('_NET_WM_NAME(UTF8_STRING) = "C:\\\\Users"\nWM_CLASS(STRING) = "wine", "Wine"')).toEqual({ title: "C:\\Users", app: "Wine" });
  });

  // Output of xprop 1.2.6 for the same window title, run with LANG unset and
  // with LC_ALL=C.UTF-8. Without a UTF-8 locale xprop writes every byte of a
  // non-ASCII character as an octal escape.
  const TITLE = 'C:\\Users\\gengar café "notes" नमस्ते';
  const XPROP_C_LOCALE = String.raw`_NET_WM_NAME(UTF8_STRING) = "C:\\Users\\gengar caf\303\251 \"notes\" \340\244\250\340\244\256\340\244\270\340\245\215\340\244\244\340\245\207"
WM_CLASS(STRING) = "gedit", "Gedit"`;
  const XPROP_UTF8_LOCALE = String.raw`_NET_WM_NAME(UTF8_STRING) = "C:\\Users\\gengar café \"notes\" नमस्ते"
WM_CLASS(STRING) = "gedit", "Gedit"`;

  it("reads a non-ASCII window title the same with or without a UTF-8 locale", () => {
    expect(parseWindowProps(XPROP_C_LOCALE)).toEqual({ title: TITLE, app: "Gedit" });
    expect(parseWindowProps(XPROP_UTF8_LOCALE)).toEqual({ title: TITLE, app: "Gedit" });
  });

  it("decodes every escape xprop writes inside a quoted string", () => {
    expect(decodeXpropString(String.raw`a\tb\nc\\d\001e`)).toBe("a\tb\nc\\d\u0001e");
    expect(decodeXpropString(String.raw`say \"hi\"`)).toBe('say "hi"');
    // A STRING property is Latin-1: one octal byte that is not valid UTF-8.
    expect(decodeXpropString(String.raw`caf\351`)).toBe("café");
    // Characters outside the BMP survive both ways.
    expect(decodeXpropString(String.raw`deploy \360\237\232\200`)).toBe("deploy 🚀");
    expect(decodeXpropString("deploy 🚀")).toBe("deploy 🚀");
    // Not an escape xprop writes: kept as the character after the backslash.
    expect(decodeXpropString(String.raw`\q`)).toBe("q");
    expect(decodeXpropString("")).toBe("");
  });

  it("decodes the app name from WM_CLASS too", () => {
    expect(parseWindowProps(String.raw`WM_CLASS(STRING) = "libreoffice", "LibreOffice Calc \342\200\224 Rapport"`)).toEqual({
      title: "",
      app: "LibreOffice Calc — Rapport",
    });
  });
});

describe("macOS parsers", () => {
  it("lists avfoundation video and audio devices", () => {
    const devices = parseAvfoundationDevices(AVFOUNDATION);
    expect(devices.video.map((d) => d.index)).toEqual([0, 1, 2, 3]);
    expect(devices.audio).toEqual([
      { index: 0, name: "MacBook Pro Microphone" },
      { index: 1, name: "ZoomAudioDevice" },
    ]);
  });

  it("keeps only the screens, in screen order, with their device index", () => {
    expect(avfoundationScreens(parseAvfoundationDevices(AVFOUNDATION))).toEqual([
      { index: 2, name: "Capture screen 0", screen: 0 },
      { index: 3, name: "Capture screen 1", screen: 1 },
    ]);
  });
});

describe("pickAvfoundationMicrophone", () => {
  const audio = [
    { index: 0, name: "iPhone 15 Microphone" },
    { index: 1, name: "MacBook Pro Microphone" },
  ];

  it("selects a numeric microphone by index, not by a name that contains the number (#485)", () => {
    expect(pickAvfoundationMicrophone("1", audio)).toBe("1");
    expect(pickAvfoundationMicrophone("0", audio)).toBe("0");
  });

  it("prefers an exact name over an index", () => {
    expect(pickAvfoundationMicrophone("1", [{ index: 0, name: "1" }, { index: 1, name: "Other" }])).toBe("0");
  });

  it("matches a name exactly, ignoring case, then as part of a name", () => {
    expect(pickAvfoundationMicrophone("macbook pro microphone", audio)).toBe("1");
    expect(pickAvfoundationMicrophone("iPhone", audio)).toBe("0");
  });

  it("falls back to part of a name for a number that is not a listed index", () => {
    expect(pickAvfoundationMicrophone("15", audio)).toBe("0");
  });

  it("passes an unlisted number through and rejects an unknown name", () => {
    expect(pickAvfoundationMicrophone("7", audio)).toBe("7");
    expect(pickAvfoundationMicrophone("2", undefined)).toBe("2");
    expect(() => pickAvfoundationMicrophone("Studio", audio)).toThrow(
      'no microphone named "Studio" (available: "iPhone 15 Microphone", "MacBook Pro Microphone")',
    );
    expect(() => pickAvfoundationMicrophone("Studio", undefined)).toThrow("(available: none listed)");
  });
});

describe("Windows parsers", () => {
  it("reads dshow audio devices in the current format, skipping alternative names", () => {
    expect(parseDshowAudioDevices(DSHOW_NEW)).toEqual(["Microphone Array (Realtek(R) Audio)", "Headset (Jabra Evolve2 65)"]);
  });

  it("reads dshow audio devices in the older sectioned format", () => {
    expect(parseDshowAudioDevices(DSHOW_LEGACY)).toEqual(["Microphone (USB Audio)"]);
  });

  it("does not treat words in a device name as DirectShow headers or aliases", () => {
    const modern = [
      '[dshow @ 1] "Backup mic (alternative name)" (audio)',
      '[dshow @ 1]   Alternative name "@device_cm_1"',
      '[dshow @ 1] "Mic [1] Alternative name" (audio)',
      '[dshow @ 1]   Alternative name "@device_cm_2"',
    ].join("\r\n");
    expect(parseDshowAudioDevices(modern)).toEqual([
      "Backup mic (alternative name)",
      "Mic [1] Alternative name",
    ]);

    const legacy = [
      "[dshow @ 1] DirectShow video devices",
      '[dshow @ 1]  "DirectShow audio devices"',
      '[dshow @ 1]  "Integrated Camera"',
      "[dshow @ 1] DirectShow audio devices",
      '[dshow @ 1]  "Backup mic (alternative name)"',
      '[dshow @ 1]     Alternative name "@device_cm_3"',
    ].join("\r\n");
    expect(parseDshowAudioDevices(legacy)).toEqual(["Backup mic (alternative name)"]);
  });
  
  it("lists multi-type dshow devices offering audio alongside video, with CRLF output", () => {
    const crlfOutput = [
      '[dshow @ 0000020b8f6f5a40] "Integrated Camera" (video)',
      '[dshow @ 0000020b8f6f5a40]   Alternative name "@device_pnp_\\\\?\\usb#vid_04f2"',
      '[dshow @ 0000020b8f6f5a40] "Cam Link 4K" (audio, video)',
      '[dshow @ 0000020b8f6f5a40]   Alternative name "@device_pnp_\\\\?\\usb#vid_0fd9"',
      '[dshow @ 0000020b8f6f5a40] "USB Capture HDMI" (video, audio)',
      '[dshow @ 0000020b8f6f5a40]   Alternative name "@device_pnp_\\\\?\\usb#vid_2935"',
      '[dshow @ 0000020b8f6f5a40] "Mystery Device" (unknown)',
      '[dshow @ 0000020b8f6f5a40] "Virtual Null" (none)',
      '[dshow @ 0000020b8f6f5a40] "Microphone Array (Realtek(R) Audio)" (audio)',
      "dummy: Immediate exit requested",
    ].join("\r\n");

    expect(parseDshowAudioDevices(crlfOutput)).toEqual([
      "Cam Link 4K",
      "USB Capture HDMI",
      "Microphone Array (Realtek(R) Audio)",
    ]);
  });

  it("reads the screens line, as an array or a single object", () => {
    const two = parseScreensLine(
      'noise\r\nS [{"name":"\\\\\\\\.\\\\DISPLAY2","x":-1920,"y":0,"width":1920,"height":1080,"primary":false},{"name":"\\\\\\\\.\\\\DISPLAY1","x":0,"y":0,"width":2560,"height":1440,"primary":true}]\r\n',
    );
    expect(primaryFirst(two).map((s) => [s.name, s.x])).toEqual([
      ["\\\\.\\DISPLAY1", 0],
      ["\\\\.\\DISPLAY2", -1920],
    ]);
    expect(parseScreensLine('S {"name":"","x":0,"y":0,"width":1366,"height":768,"primary":true}')).toEqual([
      { name: "Display 1", primary: true, x: 0, y: 0, width: 1366, height: 768, deviceIndex: 0 },
    ]);
    expect(parseScreensLine("S not json")).toEqual([]);
  });

  it("keeps the order Windows listed the screens in, so a reorder can be undone", () => {
    expect(parseScreensLine(WINDOWS_SCREENS).map((s) => [s.name, s.deviceIndex, s.primary])).toEqual([
      ["\\\\.\\DISPLAY2", 0, false],
      ["\\\\.\\DISPLAY1", 1, true],
      ["\\\\.\\DISPLAY3", 2, false],
    ]);
  });
});

describe("deviceIndexFor", () => {
  // Windows does not promise the main display is enumerated first, which is
  // the whole reason primaryFirst exists: here the main one is DXGI output 1.
  const screens = primaryFirst(parseScreensLine(WINDOWS_SCREENS));

  it("maps a display:N position back to the output number Windows gave it", () => {
    expect(screens.map((s) => s.name)).toEqual(["\\\\.\\DISPLAY1", "\\\\.\\DISPLAY2", "\\\\.\\DISPLAY3"]);
    // display:0 is the main display, which ddagrab knows as output_idx=1.
    expect(deviceIndexFor(screens, 0)).toBe(1);
    expect(deviceIndexFor(screens, 1)).toBe(0);
    expect(deviceIndexFor(screens, 2)).toBe(2);
  });

  it("is the position itself when the screens carry no enumeration index", () => {
    expect(deviceIndexFor([{ name: "only", x: 0, y: 0, width: 800, height: 600, primary: true }], 0)).toBe(0);
    expect(deviceIndexFor([], 3)).toBe(3);
  });
});

describe("parseSourceId", () => {
  it("defaults to the main display", () => {
    expect(parseSourceId(undefined)).toEqual({ kind: "display", index: 0 });
    expect(parseSourceId("display:2")).toEqual({ kind: "display", index: 2 });
    expect(parseSourceId("1")).toEqual({ kind: "display", index: 1 });
  });

  it("reads window ids in hex or decimal", () => {
    expect(parseSourceId("window:0x1a00003")).toEqual({ kind: "window", id: 0x1a00003 });
    expect(parseSourceId("window:27262979")).toEqual({ kind: "window", id: 27262979 });
  });

  it("reads both prefixes in any case", () => {
    expect(parseSourceId("DISPLAY:1")).toEqual({ kind: "display", index: 1 });
    expect(parseSourceId("Display:1")).toEqual({ kind: "display", index: 1 });
    expect(parseSourceId("WINDOW:0x1a")).toEqual({ kind: "window", id: 0x1a });
    expect(parseSourceId("Window:0X1A")).toEqual({ kind: "window", id: 0x1a });
  });

  it("rejects anything else", () => {
    expect(() => parseSourceId("screen-1")).toThrow(/unknown capture source/);
    expect(() => parseSourceId("display:")).toThrow(/unknown capture source/);
    expect(() => parseSourceId("window:0xzz")).toThrow(/unknown capture source/);
  });
});

/** A fake runner answering by command name. */
function fakeRunner(answers: Record<string, Partial<RunResult>>): Runner {
  return async (cmd, args) => {
    const key = Object.keys(answers).find((k) => cmd.endsWith(k) || `${cmd} ${args.join(" ")}`.includes(k));
    if (!key) return { status: null, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "", ...answers[key] };
  };
}

describe("listSources", () => {
  const env = { ...process.env, CLIPY_FFMPEG: FAKE_FFMPEG, PATH: process.env.PATH };

  it("lists Linux monitors, main first, and no windows without x11-utils", async () => {
    const sources = await listSources("linux", { xDisplay: ":0", env, run: fakeRunner({ xrandr: { stdout: XRANDR } }) });
    expect(sources).toEqual([
      { id: "display:0", kind: "display", name: "HDMI-1 (main)", width: 2560, height: 1440 },
      { id: "display:1", kind: "display", name: "eDP-1", width: 1920, height: 1080 },
    ]);
  });

  it("falls back to xdpyinfo for a bare X server", async () => {
    const sources = await listSources("linux", {
      xDisplay: ":99",
      env,
      run: fakeRunner({ xdpyinfo: { stdout: "  dimensions:    1024x768 pixels (271x203 millimeters)" } }),
    });
    expect(sources).toEqual([{ id: "display:0", kind: "display", name: "screen :99", width: 1024, height: 768 }]);
  });

  it("lists Linux windows when xprop and xwininfo are there", async () => {
    const sources = await listSources("linux", {
      xDisplay: ":0",
      env,
      run: fakeRunner({
        xrandr: { stdout: " 0: +*default 1280/339x720/191+0+0  default" },
        "-root _NET_CLIENT_LIST": { stdout: "_NET_CLIENT_LIST(WINDOW): window id # 0x400001" },
        "xwininfo -id 0x400001": { stdout: "  Absolute upper-left X:  0\n  Absolute upper-left Y:  0\n  Width: 640\n  Height: 480\n  Map State: IsViewable" },
        "xprop -id 0x400001": { stdout: '_NET_WM_NAME(UTF8_STRING) = "notes.txt"\nWM_CLASS(STRING) = "gedit", "Gedit"' },
      }),
    });
    expect(sources[1]).toEqual({ id: "window:0x400001", kind: "window", name: "Gedit: notes.txt", width: 640, height: 480 });
  });

  it("lists macOS screens from avfoundation", async () => {
    const sources = await listSources("darwin", { env, run: fakeRunner({ ffmpeg: { status: 1, stderr: AVFOUNDATION } }) });
    expect(sources).toEqual([
      { id: "display:0", kind: "display", name: "Capture screen 0 (main)" },
      { id: "display:1", kind: "display", name: "Capture screen 1" },
    ]);
  });

  it("lists Windows screens from PowerShell, main first", async () => {
    const sources = await listSources("win32", {
      env,
      run: fakeRunner({
        "powershell.exe": {
          stdout:
            'S [{"name":"DISPLAY2","x":1920,"y":0,"width":1280,"height":1024,"primary":false},{"name":"DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"primary":true}]',
        },
      }),
    });
    expect(sources.map((s) => s.name)).toEqual(["DISPLAY1 (main)", "DISPLAY2"]);
  });

  it("lists Windows screens from pwsh.exe when powershell.exe is absent", async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), "clipy-pwsh-"));
    writeFileSync(join(fakeDir, "pwsh.exe"), "");
    const pwshEnv = { ...env, PATH: fakeDir };
    try {
      const sources = await listSources("win32", {
        env: pwshEnv,
        run: fakeRunner({
          "pwsh.exe": {
            stdout:
              'S [{"name":"DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"primary":true}]',
          },
        }),
      });
      expect(sources.map((s) => s.name)).toEqual(["DISPLAY1 (main)"]);
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  it("still offers the main display on Windows when PowerShell is missing", async () => {
    expect(await listSources("win32", { env, run: fakeRunner({}) })).toEqual([{ id: "display:0", kind: "display", name: "Display 1 (main)" }]);
  });
});

const PACTL_SOURCES = [
  "0\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\tmodule-alsa-card.c\ts16le 2ch 44100Hz\tSUSPENDED",
  "1\talsa_input.pci-0000_00_1f.3.analog-stereo\tmodule-alsa-card.c\ts16le 2ch 44100Hz\tRUNNING",
  "2\tbluez_input.00_1B_66_AA_BB_CC.0\tmodule-bluez5-device.c\ts16le 1ch 16000Hz\tIDLE",
  "",
].join("\n");

describe("parsePactlSources", () => {
  it("reads source names and skips the .monitor sources of outputs", () => {
    expect(parsePactlSources(PACTL_SOURCES)).toEqual(["alsa_input.pci-0000_00_1f.3.analog-stereo", "bluez_input.00_1B_66_AA_BB_CC.0"]);
  });

  it("copes with CRLF, blank lines and junk", () => {
    expect(parsePactlSources("\r\nnot a source line\r\n3\tmic\tmodule\tspec\tIDLE\r\n")).toEqual(["mic"]);
  });
});

describe("listMicrophones", () => {
  const env = { ...process.env, CLIPY_FFMPEG: FAKE_FFMPEG, PATH: process.env.PATH };

  it("lists macOS microphones from the avfoundation audio devices", async () => {
    const mics = await listMicrophones("darwin", { env, run: fakeRunner({ ffmpeg: { status: 1, stderr: AVFOUNDATION } }) });
    expect(mics).toEqual(["MacBook Pro Microphone", "ZoomAudioDevice"]);
  });

  it("lists Windows microphones from dshow, new and legacy formats", async () => {
    expect(await listMicrophones("win32", { env, run: fakeRunner({ ffmpeg: { status: 1, stderr: DSHOW_NEW } }) })).toEqual([
      "Microphone Array (Realtek(R) Audio)",
      "Headset (Jabra Evolve2 65)",
    ]);
    expect(await listMicrophones("win32", { env, run: fakeRunner({ ffmpeg: { status: 1, stderr: DSHOW_LEGACY } }) })).toEqual(["Microphone (USB Audio)"]);
  });

  it("lists PulseAudio sources on Linux, without monitors", async () => {
    const mics = await listMicrophones("linux", { env, run: fakeRunner({ pactl: { stdout: PACTL_SOURCES } }) });
    expect(mics).toEqual(["alsa_input.pci-0000_00_1f.3.analog-stereo", "bluez_input.00_1B_66_AA_BB_CC.0"]);
  });

  it("falls back to ALSA's default on Linux without pactl or with only monitors", async () => {
    expect(await listMicrophones("linux", { env, run: fakeRunner({}) })).toEqual(["default"]);
    const onlyMonitor = "0\talsa_output.analog-stereo.monitor\tmodule-alsa-card.c\ts16le 2ch 44100Hz\tIDLE\n";
    expect(await listMicrophones("linux", { env, run: fakeRunner({ pactl: { stdout: onlyMonitor } }) })).toEqual(["default"]);
  });

  it("returns nothing on macOS and Windows when ffmpeg cannot be found", async () => {
    const noFfmpeg = { PATH: "" };
    expect(await listMicrophones("darwin", { env: noFfmpeg, run: fakeRunner({}) })).toEqual([]);
    expect(await listMicrophones("win32", { env: noFfmpeg, run: fakeRunner({}) })).toEqual([]);
  });
});

const PACTL_MONITOR_SOURCES = [
  "0\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\tPipeWire\tfloat32le 2ch 48000Hz\tSUSPENDED",
  "1\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\tfloat32le 2ch 48000Hz\tRUNNING",
  "2\tbluez_output.00_11_22_33_44_55.1.monitor\tPipeWire\ts16le 2ch 44100Hz\tIDLE",
  "",
].join("\n");

describe("Linux system audio (pactl)", () => {
  it("parses .monitor sources from pactl list short sources", () => {
    expect(parsePactlMonitors(PACTL_MONITOR_SOURCES)).toEqual([
      "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor",
      "bluez_output.00_11_22_33_44_55.1.monitor",
    ]);
    expect(parsePactlMonitors("")).toEqual([]);
  });

  it("resolves defaultSinkMonitor via pactl get-default-sink", async () => {
    const mon = await defaultSinkMonitor(fakeRunner({ "get-default-sink": { stdout: "alsa_output.pci-0000_00_1f.3.analog-stereo\n" } }));
    expect(mon).toBe("alsa_output.pci-0000_00_1f.3.analog-stereo.monitor");
  });

  it("falls back to pactl info when get-default-sink fails", async () => {
    const mon = await defaultSinkMonitor(
      fakeRunner({
        "get-default-sink": { status: 1, stderr: "No valid command specified." },
        "pactl info": { stdout: "Server Name: pulseaudio\nDefault Sink: bluez_sink.AA_BB\nDefault Source: mic\n" },
      }),
    );
    expect(mon).toBe("bluez_sink.AA_BB.monitor");
  });

  it("returns null from defaultSinkMonitor when pactl is missing or output is empty", async () => {
    expect(await defaultSinkMonitor(fakeRunner({}))).toBeNull();
    expect(
      await defaultSinkMonitor(
        fakeRunner({
          "get-default-sink": { stdout: "   \n" },
          "pactl info": { stdout: "Server Name: pulseaudio\nDefault Sink:   \n" },
        }),
      ),
    ).toBeNull();
  });

  it("lists monitor sources with listSystemAudioSources", async () => {
    expect(await listSystemAudioSources(fakeRunner({ "list short sources": { stdout: PACTL_MONITOR_SOURCES } }))).toEqual([
      "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor",
      "bluez_output.00_11_22_33_44_55.1.monitor",
    ]);
    expect(await listSystemAudioSources(fakeRunner({}))).toEqual([]);
  });
});
