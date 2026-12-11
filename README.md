# Live Explainer

**Real-time, quality-gated explainer videos from your AI coding agent.**

Ask Claude Code, Codex, or Antigravity to *"explain this codebase as a video"* and Live Explainer starts playing a narrated, animated technical walkthrough in your browser as soon as the first scenes pass validation—while the agent is still reading later parts of the repository.

## Quick Start

You need [Node.js](https://nodejs.org) 22 or newer and Google Chrome. Built and tested on an Apple Silicon Mac; Windows, Linux and Intel Macs are untested.

### 1. Install

**Claude Code**

```bash
claude plugin marketplace add kolinhuang0427/live-explainer
claude plugin install live-explainer@live-explainer
```

**Codex, Antigravity, or all of them at once**

```bash
git clone https://github.com/kolinhuang0427/live-explainer.git
cd live-explainer
node install.mjs --codex --antigravity
```

`--claude` installs it as a plain Claude Code skill instead of a plugin, and `--all` covers all three. Use either the plugin or `--claude`, not both, or Claude Code will list the skill twice.

The installer copies `plugin/` to `~/.claude/skills/live-explainer`, `~/.codex/skills/live-explainer`, and for Antigravity both `~/.gemini/skills/live-explainer` (read by the `agy` CLI) and `~/.agents/skills/live-explainer` (read by the desktop app).

### 2. Ask your agent

> "Explain this codebase as a video."

The agent opens the player first, sends the opening scenes from a quick first look at the project, then keeps reading and writing while you watch. It can export an MP4 when finished.

The first time, it offers to download the narrator's voice (about 80 MB, under a minute). Say no and narration falls back to the robotic macOS `say` voice, or to captions only.

### Try it without an agent

From a clone of this repository, set up the voice and watch the built-in demo:

```bash
plugin/scripts/live-explainer setup-voice --yes
plugin/scripts/live-explainer demo
```

## Browser Player and Export MP4

While the film plays, the browser player provides scrubbing, chapter navigation (`Escape` closes the chapter panel), captions toggle, speed controls, and an **Export MP4** button in both the transport bar and the ended screen:

- Clicking **Export MP4** asks the running daemon to render the video, streams live progress, and shows a **Download MP4** link alongside the saved file path (`$LIVE_EXPLAINER_HOME/films/<filmId>/export/<filmId>.mp4`).
- Exports run against a snapshot of currently ready scenes without blocking authoring, so the agent can continue adding new scenes while an export is in progress.

## Requirements and Graceful Degradation

Live Explainer requires **Node.js >= 22** with zero npm dependencies. Optional system tools unlock higher tiers:

| Tool | What it enables | If missing |
|---|---|---|
| **Google Chrome / Chromium** | Real headless layout verification (`overflow`, `clipped`, `offstage`, `overlap`, `small-text`, `low-contrast`) and MP4 frame capture | Layout checking falls back to `static` character limits; MP4 `export` is unavailable |
| **ffmpeg & ffprobe** | H.264 / AAC MP4 rendering via `export` | Live browser playback works normally; MP4 `export` returns a clear error |
| **Phonon voice** (default narrator; set up once with `setup-voice --yes`) | Natural-sounding spoken narration and audio-synced beat timing | Falls back to Kokoro if that is set up, then to macOS `say` (robotic), then to `none` (silent playback with word-count pacing and on-screen captions) |

Run `doctor` to inspect what is available on your machine (`doctor` lists up to 12 top English macOS voices with `voiceCount` for the total; pass `--voices` for the full installed list):

```bash
plugin/scripts/live-explainer doctor
plugin/scripts/live-explainer doctor --voices
```

## How the Quality Gate Works

The model never writes raw HTML, CSS, or JS. Every scene is strict JSON using one of 10 vetted visual templates (`title`, `section`, `bullets`, `code`, `filetree`, `diagram`, `steps`, `compare`, `callout`, `recap`) and must pass five sequential stages before reaching the player:

1. **Schema** — validates types, field lengths, beat counts, and internal references.
2. **Text** — rejects newlines, control characters, leading/trailing whitespace, and unsupported markdown (only `` `inline code` `` is allowed).
3. **Grounding** — verifies referenced files exist inside `--root`, blocks path traversal, symlinks escaping `--root`, and sensitive files (`.env*`, `*.key`, `.git/`, etc.), and reads real source lines directly from disk.
4. **Voice & Pacing** — synthesizes beat audio, trims/normalizes loudness, rejects anomalous audio durations, and checks scene duration (2.5 s–45 s).
5. **Layout** — renders every beat in headless Chrome at 1920×1080 and verifies zero overflow, clipping, off-stage placement, box overlap, tiny text, or low contrast.

Rejected scenes return structured `{ code, path, message, hint }` diagnostics so the agent can fix them immediately without publishing broken frames to the viewer.

## Voices

**Phonon is the default narrator.** It is a small neural voice by Gradium that runs entirely on your machine, on the processor alone: no graphics card, no Python, no account. The usual voice is Trevor, an American man. It needs a one-time setup, which the skill tells the agent to run before the first film. The first command below only shows what would be installed and changes nothing; the second installs it:

```bash
plugin/scripts/live-explainer setup-voice
plugin/scripts/live-explainer setup-voice --yes
```

`setup-voice --yes` downloads about 80 MB into `$LIVE_EXPLAINER_HOME/voices/phonon/` (default `~/.live-explainer/voices/phonon/`): the `ptts` program from [GitHub](https://github.com/gradium-ai/xn-ptts), and the [model](https://huggingface.co/gradium/phonon-31m-en) and 25 [English voices](https://huggingface.co/gradium/phonon-voices) from Hugging Face. Every file is pinned to one version and checked against its SHA-256 before use, and then a test sentence is spoken. After that, narration never uses the network. Nothing is downloaded until that command runs. Until then, narration falls back to another voice, and `doctor` and `start` say so in their `advice` field.

**What it needs.** macOS 15 or newer, Linux with glibc 2.35 or newer, or Windows 10 or newer; Intel and AMD processors need AVX2 (most made since 2013). One sentence takes one processor core and about 350 MB of memory while it is spoken. On a recent Apple Silicon MacBook it narrates about 20 times faster than speech, and about 5 times faster on a single low-power core. It has been run on Apple Silicon only; the Linux, Windows and Intel Mac downloads are pinned but untested here. The program is open source but not notarized by Apple.

**Another voice.** `doctor --voices` lists all 25, and `start --voice-name juniper` uses one for that film. `--rate` changes the pace (185 is normal, higher is faster).

Licences: the program is MIT or Apache-2.0; the model and the voices are Apache-2.0.

### Kokoro, the fallback

On a machine without a Phonon build, `setup-voice --yes` installs Kokoro instead. You can also ask for it, which needs [`uv`](https://docs.astral.sh/uv/) and about 340 MB:

```bash
plugin/scripts/live-explainer setup-voice --voice kokoro --yes
```

It downloads two model files from the `kokoro-onnx` GitHub release into `voices/kokoro/`, creates a private Python environment there, and speaks a test sentence. On Apple Silicon Macs with macOS 14 or newer it also prepares narration on the GPU (pinned `mlx` and `onnx`, about 210 MB more on disk), and uses it only if it sounds the same as the CPU and is faster.

`doctor` shows which device Kokoro uses (`tts.kokoro.device`):

- **`gpu`**: one worker, roughly ten times faster than speech on an M-series Mac, using 1–2 GB of GPU memory while it speaks. If the GPU fails mid-film, that sentence is redone on the CPU, which then takes over.
- **`cpu`**: a small pool of workers (by default two with three threads each on a 10-core machine, about 0.5 GB of memory per worker). Override with `LIVE_EXPLAINER_KOKORO_WORKERS` (1–4) and `LIVE_EXPLAINER_KOKORO_THREADS` (1–16). To keep the GPU free, set `LIVE_EXPLAINER_KOKORO_DEVICE=cpu`.

### Choosing an engine (`--voice`)

- `auto` (default): `command` (if `LIVE_EXPLAINER_TTS_CMD` is set) → `phonon` (once set up) → `kokoro` (if set up) → macOS `say` (preferring Premium/Enhanced voices, then `Samantha`, then `Daniel`) → `none`.
- `phonon`, `kokoro`: require that voice; `start` fails if it is not set up.
- `say`: built-in macOS speech synthesis (`say`).
- `command`: custom command template via `LIVE_EXPLAINER_TTS_CMD` (JSON arg array with `{text_file}` and `{out}`).
- `none`: silent mode with estimated timing and captions.

## Security Notes

- **Localhost only**: the daemon binds `127.0.0.1` on an ephemeral port, rejects invalid `Host` headers, sets no CORS headers, and enforces strict CSP (`script-src 'self'`, no external requests).
- **Authenticated control**: CLI control endpoints require a per-film bearer token stored at mode `0600`.
- **Zero HTML injection**: all scene text reaches the DOM via `textContent`; `innerHTML` and `eval` are banned by `npm run lint`.
- **Root-jailed grounding**: file reads are `realpath`-checked against `--root` and refuse sensitive files/directories.

## Uninstall

For the Claude Code plugin:

```bash
claude plugin uninstall live-explainer@live-explainer
```

For copies made by `install.mjs` (only removes folders carrying `.live-explainer-install.json` or symlinks created by the installer, unless `--force` is passed):

```bash
node install.mjs --all --uninstall
```

Films and voices stay in `~/.live-explainer`; delete that folder to remove them too.

## Development

No dependencies and no build step.

```bash
npm test
npm run lint
node install.mjs --claude --link
```

`--link` makes a symlink to `plugin/` instead of a copy, so changes apply at once.

## License

[MIT](LICENSE). The voices are downloaded separately under their own licences, listed above.
