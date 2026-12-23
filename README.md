# Mixing Pal

Read-only desktop mentor for Ableton Live 12 on macOS. It reads your open Live
set, measures live or bounced audio locally, and answers mixing and arrangement
questions in plain language without editing your project.

**[Download for macOS (.dmg)](https://api.mixingpal.com/v1/downloads/stable/macos)**
· [Watch 30s demo](https://mixingpal.com/#console)
· [Plans & 7-day free trial](https://mixingpal.com/#plans)
· [Run from source (BYOK)](#run-it-from-source)

- **Requirements:** macOS (Apple silicon or Intel) and Ableton Live 12 (Lite,
  Intro, Standard, or Suite; no Max for Live needed). Live audio tap needs
  macOS 14.2+; set reading and bounce analysis work on macOS 11+.
- **Signed build:** Apple-notarized universal `.dmg` with a 7-day free trial
  and no card required, or build locally from this MIT repo with your own API
  key.

![Mixing Pal floating beside an open Ableton Live 12 set](https://mixingpal.com/mixingpal-hero-demo-poster.jpg)

## What the model sees

The app keeps a mirror of the open set and sends the model a compact summary
with every question:

```text
SET  132 BPM · A Minor · stopped
SECTIONS (beats; bars assume 4/4)  «Intro» 0 (bar 1), «Drop» 64 (bar 17)
GOAL  dark garage, 2am
REFERENCES  (whole tracks)
 «Anchor» · note «low end» · -10.5 LUFS · low peak 49 Hz · sub <60 Hz 24% · side/mid -9.5 dB · <150 Hz correlation 0.98 · contrast 7 LU
LIVE AUDIO  listening (captured: Mix, «Drums», «Bass»)

TRACKS  (4)
 0 «Pad» -6.0 dB — selected
 1 «Drums» -3.0 dB
 2 «Vox» -8.0 dB
 3 «Bass» -5.0 dB
```

When the model needs more, it calls one of sixteen read-only tools: track
detail, track overview, the mixer, clips, clip notes, the arrangement,
arrangement notes, selected clip (with Drum Rack pad names), selected device,
device chains, device parameters, rack contents, samples, local bounce spectral
analysis, optional passive live audio capture (macOS 14.2+ CoreAudio tap), and
local reference track profiles.

Each question includes the name, note and available measurements for each
active reference. The model can request more detail, including the loudest
and quietest windows. To compare measurements with your mix, it needs a
live capture or a bounce.

Mixing Pal analyzes audio on your Mac. Audio files stay there, and the
connector never writes to the set.

### Verify it in the code

- Read-only Live connector: [`remote-script/`](remote-script/)
- Local CoreAudio tap and DSP measurement:
  [`src-tauri/src/audio_tap/`](src-tauri/src/audio_tap/) and
  [`src-tauri/src/analysis/`](src-tauri/src/analysis/)
- All sixteen read-only tool handlers: [`src-tauri/src/tools/`](src-tauri/src/tools/)

## How it fits together

- **The app** (`src/`, `src-tauri/`) is Tauri 2: a Rust core with a React
  frontend. It holds the set mirror, the OSC socket, the tools and the model
  client.
- **The connector** (`remote-script/`) is a Python Remote Script that Live
  loads at startup. It talks to the app over OSC. It builds on
  [AbletonOSC](https://github.com/ideoforms/AbletonOSC), vendored unmodified at
  a pinned commit. The app installs the connector on first run.
- **The proxy** (`proxy/`) is a Cloudflare Worker. It holds the model provider
  key, signs producers in with an email code, charges for plans through
  Stripe, and serves app updates.

The app and the connector agree on a wire version in
`shared/wire-version.json`. The app checks it at connect, so it can say "your
connector is stale" instead of misreading a reply.

## Run it from source

You need a Rust toolchain, Node 22, Python 3 and Ableton Live 12.

```bash
npm install
npm run tauri dev -- --features direct-provider
```

The `direct-provider` feature skips sign-in. Open the settings, and under
**Model settings** enter a base URL, a model name and an API key. The base URL
defaults to OpenRouter. The model has to support tool calls.

## Tests

```bash
npm test                    # frontend and connector
cd src-tauri && cargo test  # Rust
cd proxy && npm test        # the Worker
```

Two eval suites, `src-tauri/tests/evals.rs` and `src-tauri/tests/craft.rs`,
run the real prompt and tools against a real model and a fake Live. They cost
money, so a plain `cargo test` skips them. The header comment in each file
says how to run it.

## More

- `docs/ROADMAP.md`: what shipped, what did not, and why.
- `.github/workflows/`: the signed release and the pilot and stable update
  channels.
- `cd proxy && npm run deploy -- help`: the proxy's deploy procedure.

## License

MIT. See `LICENSE`. The vendored AbletonOSC code is also MIT. Its license is
at `remote-script/MixingPal/LICENSE-AbletonOSC.md`.
