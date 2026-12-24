# Ajazz AK820 Pro — Unofficial WebHID Configurator

A browser-based configurator for the **Ajazz AK820 Pro** mechanical keyboard,
built because the official software is Windows-only. It talks to the keyboard
directly from the browser via the [WebHID API](https://developer.mozilla.org/docs/Web/API/WebHID_API)
— no native driver or install required.

> ⚠️ **Unofficial.** Not affiliated with Ajazz or Epomaker. Use at your own risk.

## Features

- **Clock sync** — push your computer's date/time to the keyboard's LCD (with
  optional hourly auto-resync, also after a time change or when the computer
  wakes up; the page has to stay open).
- **RGB lighting** — pick from the 20 onboard effects and tune colour,
  brightness, speed, direction, and rainbow mode.
- **Music mode** (experimental) — reactive RGB that follows your audio.
  Over USB-C the app streams per-key colours (an equalizer across the
  keyboard, like the vendor software); over the 2.4 GHz dongle it streams
  the spectrum and the keyboard draws the bars itself. The analyzer uses a
  mel-spaced filterbank, automatic gain control, a noise gate, fast-attack/
  slow-decay smoothing and optional beat detection (see [Music mode](#music-mode)),
  with mic / input-device / tab-system-audio sources, a sensitivity slider
  and a beat-pulse toggle. Opt-in, capped at 20 frames/s, and the frames are not
  written to the keyboard's saved settings. When you stop, a wired keyboard
  returns to its saved lighting by itself; over the dongle the app sends back
  the lighting it applied last.
- **Auto-sleep** — set the display/lighting sleep timeout (Never / 1 / 5 / 30 min).
  The keyboard takes several settings in one message, so this also puts the key
  response time, the Fn key mode and the Win, Alt+Tab and Alt+F4 locks back to
  factory values. The keyboard may forget these settings when it is switched off.

## Requirements

- A **Chromium-based browser** (Chrome, Edge, Brave, …). WebHID is **not**
  available in Firefox or Safari.
- A **secure context**: the deployed HTTPS site, or `http://localhost` in dev.
- The keyboard connected via **USB-C (wired)**, or plugged into the
  **2.4 GHz dongle** — lighting, clock sync and the sleep timer all work over
  the dongle. Bluetooth is **not** supported.

### Linux permissions (udev)

If the connect dialog shows the keyboard but it fails to open, your user
probably lacks permission for the raw HID node. Create this udev rule (also in
[`udev/`](udev/70-ajazz-ak820pro.rules)):

```
# /etc/udev/rules.d/70-ajazz-ak820pro.rules
KERNEL=="hidraw*", ATTRS{idVendor}=="0c45", ATTRS{idProduct}=="8009", MODE="0660", GROUP="input", TAG+="uaccess"
KERNEL=="hidraw*", ATTRS{idVendor}=="0c45", ATTRS{idProduct}=="800a", MODE="0660", GROUP="input", TAG+="uaccess"
KERNEL=="hidraw*", ATTRS{idVendor}=="0c45", ATTRS{idProduct}=="fdfd", MODE="0660", GROUP="input", TAG+="uaccess"
```

Then reload, unplug the keyboard and plug it back in:

```sh
sudo udevadm control --reload-rules && sudo udevadm trigger
```

The file name has to start with a number below 73, because systemd's
`73-seat-late.rules` gives access to the devices tagged before it. An earlier
version of this page said `99-…`, which is too late for that. If you have that
file, delete it.

## Development

Uses **Node 26** (pinned via [`fnm`](https://github.com/Schniz/fnm) /
`.node-version`) and **TanStack Start** + **Tailwind CSS**.

```sh
fnm use            # picks up .node-version (Node 26)
npm install
npm run dev        # http://localhost:3000
```

Open the dev URL in Chrome/Chromium, plug the keyboard in via USB-C, click
**Connect**, and approve the device prompt.

```sh
npm test           # uses a fake keyboard (src/test/fake-hid.ts), never a real one
```

## Build & deploy (Netlify)

```sh
npm run build      # outputs dist/client + a Netlify SSR function
```

`netlify.toml` is preconfigured (`vite build` → publish `dist/client`). Push to
GitHub and connect the repo on Netlify; it reads `.node-version` for Node 26.

## How it works

All control traffic is sent as 64-byte **unnumbered HID feature reports**
(report ID `0x00`) to the keyboard's vendor control collection
(`usagePage 0xFF13`, interface 3). Each setting is applied as a short sequence:
`reset → configure → (read-back) → data → save → (read-back)`. A sequence is
never interrupted by another one, only one tab can hold the keyboard at a time,
and nothing is sent until you click a button (over the dongle the app also
checks that the keyboard answers when you connect, and then sends the time once
per second). Over the
2.4 GHz dongle the app instead sends 32-byte output reports on usage page
`0xFF60` (`src/lib/wireless-protocol.ts`), and some wired units speak a
64-byte `0xAA` output-report protocol (`src/lib/vendor-protocol.ts`).

- `src/lib/protocol.ts` — pure packet builders (no DOM).
- `src/lib/device.ts` — WebHID connect, the report queue + high-level `syncTime` / `setLightingMode`
  / `setSleepTimer` (plus the music-mode senders `sendLiveFrame` /
  `sendMusicSpectrum`).
- `src/lib/music-protocol.ts` / `src/lib/music-engine.ts` — pure music-mode
  pieces: vendor LED indices + live-frame packing, the mel filterbank and the
  stateful analyzer (gate → AGC → tilt → smoothing → beat), and bands →
  per-key colours / dongle bar heights.
- `src/lib/music-stream.ts` — audio capture (mic, input devices via
  `getUserMedia`, tab/screen audio via `getDisplayMedia`), the
  `AnalyserNode` glue (float spectrum, smoothing off) and the frame-paced
  music loop.
- `src/components/Configurator.tsx` — the UI.

### Not implemented

- **Music mode over the vendor `0xAA` interface** — music mode works over the
  legacy USB interface and the 2.4 GHz dongle (see Features); the third
  transport (`vendor-protocol.ts`) has no decoded music path yet.
- **Custom LCD images** — the image-upload byte format isn't publicly decoded,
  and reverse-engineering it would require capturing the Windows software's USB
  traffic. The LCD clock still works via clock sync.
- **Key remapping / macros** — not yet decoded for this model.
- **Bluetooth configuration** — the 2.4 GHz dongle covers lighting, clock sync
  and the sleep timer, but Bluetooth is not supported.

## Music mode

The first version's simple "mean of log-spaced bands vs a fixed threshold"
approach saturated on loud music and stayed flat on quiet music. The current
analyzer is ported, with credit, from proven open-source audio-reactive LED
projects:

- [scottlawsonbc/audio-reactive-led-strip](https://github.com/scottlawsonbc/audio-reactive-led-strip)
  (MIT) — the **mel-spaced triangular filterbank** (`melbank.py`, 21 bands over
  ~40 Hz–16 kHz), the **asymmetric `ExpFilter`** smoothing with separate
  rise/decay alphas (`dsp.py`: fast attack, slower decay so trails linger), and
  **gain normalization through a slowly decaying peak follower**
  (`visualization.py`: `gain.update(y); y /= gain.value`).
- The **WLED audio-reactive usermod**
  ([atuline/WLED `audio_reactive.h`](https://github.com/atuline/WLED/blob/master/wled00/audio_reactive.h),
  also shipped as the MoonModules WLED-MM audioreactive usermod, MIT) — the
  **noise gate with a closing delay** ("squelch": silence only zeroes the
  output after a hold time, so gaps between notes don't flash), **AGC built on
  a peak follower** (WLED adds a PI controller and emergency zones on top; we
  use the peak-follower core with an instant rise and a slow ~4.5 s decay),
  **per-band pink/tilt compensation** (`fftResultPink[]` — we use the same
  rising-with-frequency shape as a smooth √f curve, clamped to 6×) so high
  bands aren't permanently empty, and **"poor man's" beat detection**: the
  low-band level is compared against its recent average + deviation, must be
  rising, and respects a refractory gap; a hit adds a decaying pulse that
  boosts the bars. The full WLED pipeline also informed the ordering: gate
  before gain, gain before display mapping.
- [LedFx](https://github.com/LedFx/LedFx) — melbank + smoothing ideas,
  consistent with the two above.

The `AnalyserNode` runs at `fftSize 2048` with its own smoothing disabled;
the app reads `getFloatFrequencyData()` and does all smoothing/gating/AGC in
the pure, unit-tested engine (`src/lib/music-engine.ts`, `createMusicAnalyzer()`).
A **Sensitivity** slider biases the post-AGC gain (quiet songs fill the range
without saturating loud ones), and a **Beat pulse** toggle enables the kick
detection/boost. The frame loop stays at 20 fps — below the vendor software's
~23 fps over USB, on the documented safe side.

### Audio sources

- **Microphone** — `getUserMedia` with `echoCancellation`, `noiseSuppression`
  and `autoGainControl` all off, so the analyzer sees raw audio.
- **Input device** — pick any capture device by id (same raw-audio
  constraints). On Linux with PipeWire or PulseAudio, every output sink also
  exposes a **"Monitor of …"** capture source, and both Chromium and Firefox
  list those monitors as normal input devices — picking a monitor captures
  everything playing on that output, i.e. whole-system audio. (Check the
  picker: if you see "Monitor of Built-in Audio Analog Stereo", that's your
  system audio.)
- **Tab / system audio** — `getDisplayMedia`; tick **"Also share tab audio"**
  for a tab, or share an **entire screen** and tick **"Also share system
  audio"** (Chrome offers system audio only for full-screen sharing, and not
  on every OS).

**Per-app audio on Linux (PipeWire / PulseAudio)** — route just one app (e.g.
Spotify) into a private sink and pick its monitor as the input device:

```sh
pactl load-module module-null-sink sink_name=ajazz_music \
    sink_properties=device.description=Ajazz-Music
pactl load-module module-loopback source=ajazz_music.monitor   # keeps Spotify audible for you
pactl list sink-inputs | grep -E 'Sink Input #|application.name'   # INDEX = the # above "Spotify"
pactl move-sink-input INDEX ajazz_music    # send only Spotify there
```

Then choose **Monitor of Ajazz-Music** in the app's input-device list. You can
also move the app by dragging it in pavucontrol (Playback tab), or with
qpwgraph / Helvum on PipeWire. (Both modules are PulseAudio standards that
PipeWire implements in its pulse compatibility layer:
[module docs](https://www.freedesktop.org/wiki/Software/PulseAudio/Documentation/User/Modules/).)

**Per-app audio on Windows** — Chrome's screen share can capture system audio
only for an entire screen, not per window/app. To follow a single app, send
its output to a virtual cable (e.g. [VB-Cable](https://vb-audio.com/Cable/))
or use Stereo Mix if your driver exposes it, then pick that recording device
in the input-device list.

**System audio on macOS** — browsers cannot capture system audio at all. The
standard workaround is [BlackHole](https://existential.audio/)'s virtual
driver (free): create a **Multi-Output Device** (speakers + BlackHole) so you
still hear everything, set the system/app output to it, and pick BlackHole in
the input-device list. The commercial Loopback app does the same with more
deployment options.

> Mic note: a noisy room can dominate the AGC (as with WLED's default
> squelch). Prefer the input-device/tab sources for accuracy; use the
> Sensitivity slider to tame a noisy microphone.

## Credits

Protocol reverse-engineering builds on prior community work:

- [gohv/EPOMAKER-Ajazz-AK820-Pro](https://github.com/gohv/EPOMAKER-Ajazz-AK820-Pro)
  (Rust) — lighting / time / sleep byte layouts.
- [KyleBoyer/TFTTimeSync-node](https://github.com/KyleBoyer/TFTTimeSync-node)
  (Node.js) — verified command sequences.
- [TaxMachine/ajazz-keyboard-software-linux](https://github.com/TaxMachine/ajazz-keyboard-software-linux)
  and [fpb/ajazz-ak820-pro](https://github.com/fpb/ajazz-ak820-pro) — hardware
  and protocol notes.
- Music-mode audio algorithms ported from
  [scottlawsonbc/audio-reactive-led-strip](https://github.com/scottlawsonbc/audio-reactive-led-strip),
  the [WLED audio-reactive usermod](https://github.com/atuline/WLED/blob/master/wled00/audio_reactive.h)
  (WLED-MM / MoonModules), and [LedFx](https://github.com/LedFx/LedFx) — see
  [Music mode](#music-mode).
