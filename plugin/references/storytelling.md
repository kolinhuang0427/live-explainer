# Storytelling and Narrative Arc

A good codebase explainer video works like a short, clear technical talk—not a file-by-file inventory. Viewers stay oriented when every scene has one clear job and moves cleanly from the problem, to the map, to one concrete trace, to the core internals, to sharp edges, and finally a crisp recap.

---

## 1. The 7-Part Codebase Narrative Arc

1. **Hook** (`title`) — Frame the tension or design problem the repository solves in plain language.
2. **What it is & who uses it** (`bullets`) — State the observable guarantees, inputs, outputs, and caller contract.
3. **Map of the parts** (`filetree` or `diagram`) — Show where responsibilities live before opening any code.
4. **Follow one request or piece of data** (`section` + `diagram` + `code`) — Trace one concrete execution path end to end so abstract module names stick.
5. **The 2–3 mechanisms that matter** (`steps` + `code` + `compare`) — Explain the non-obvious algorithms, data structures, or tradeoffs that make the system work.
6. **Sharp edges** (`callout` or `code`) — Highlight limits, invariants, validation guards, or failure modes a contributor must respect.
7. **Recap** (`recap`) — Synthesize 2–4 takeaways and a concrete next command or file to explore.

---

## 2. Rules for Spoken Narration and Pacing

- **Speak to the ear, not the eye**: Write what you would say out loud, 12–35 words per beat (gate limits: 4–45 words, <= 320 chars). Never read punctuation, braces, or arguments symbol by symbol. If a line would sound odd said to a colleague, rewrite it:

  | Reads well on paper | Sounds natural |
  |---|---|
  | "Link creation is idempotent: shortening the same URL twice returns its existing code." | "Shorten the same link twice, and you get the same code back." |
  | "Server startup and HTTP dispatch live in `server.mjs` and `router.mjs`." | "`server.mjs` starts things up, and `router.mjs` decides what to do with each request." |
  | "This loop guards against truncated hash collisions by calling `makeCode` with an incrementing `attempt`." | "What if two links get the same code? This loop keeps trying until it finds a free one." |
  | "Separating fast memory reads from durable appends keeps redirects predictable." | "That split is the whole trick. The log can grow, and redirects stay just as fast." |

- **Vary the rhythm**: Follow a long sentence with a short one. Open some beats with a link to the last one ("So", "But", "Here's the catch"), and ask a real question every few scenes. Do not start every beat the same way, and do not overdo either trick.
- **Define terms on first use**: Introduce what `byUrl`, `JSONL`, or `MAX_BODY_BYTES` means before relying on it.
- **Sync visuals to beats**: Every beat should reveal or focus the exact lines, files, or nodes the voice is describing right then.
- **Respect pacing budgets**: Keep scenes between `2.5 s` and `45 s`, keep individual beats under `16 s`, and avoid showing more than three scenes of the same `type` in a row.
- **Release early, then buffer**: Submit `s01-hook` and the opening overview together right after `start` so playback begins immediately; then batch 2–4 scenes per chapter while updating `note` between reads.

---

## 3. Worked Example: `demo/film.json` (TinyLink URL Shortener)

The built-in demo (`demo/film.json` over `demo/sample-repo`) explains a 6-file zero-dependency Node URL shortener in **4 chapters** and **11 scenes**, using all **10 scene types**:

### Outline (`ch1`–`ch4`)

- **`ch1` — Overview and layout**: What TinyLink does and how its modules fit together.
- **`ch2` — Following a request**: Tracing a shorten request from the router to storage.
- **`ch3` — Core mechanisms and limits**: Collision probing, persistence, read vs write paths, and body guards.
- **`ch4` — Wrap-up**: Key design takeaways and how to verify locally.

Run it yourself with no model involved:

```bash
{{SKILL_DIR}}/scripts/live-explainer demo
```

### Scene-by-Scene Breakdown

| Scene | Chapter | Type | Arc Role | Why it works |
|---|---|---|---|---|
| `s01-hook` | `ch1` | `title` | **Hook** | Frames the core tension (save every link safely, but send readers on their way instantly) in two crisp beats. |
| `s02-what` | `ch1` | `bullets` | **What it is** | Introduces three promises (same link, same code; redirects from memory; a log that survives restarts) one beat at a time, in plain words, while the screen shows the precise terms. |
| `s03-map` | `ch1` | `filetree` | **Map of the parts** | Shows all 6 files under `sample-repo/`, first `focus: "all"`, then highlighting server/router vs hash/store. |
| `s04-ch2` | `ch2` | `section` | **Chapter pivot** | Signals the shift from static layout to tracing a live `POST /shorten` request. |
| `s05-flow` | `ch2` | `diagram` | **Data-flow map** | Reveals `client` + `router`, then `hash`, then `store`, before showing code inside those modules. |
| `s06-router` | `ch2` | `code` | **Follow one request** | Grounded directly in `src/router.mjs` lines `40–53`, stepping focus down from JSON parsing (`[40, 46]`), to `normalizeUrl` (`[47, 50]`), to `store.save` (`[51, 53]`) with right-side `note` annotations. |
| `s07-collision` | `ch3` | `steps` | **Mechanism overview** | Walks through the four steps of `store.save` (reverse index, hash, collision probe, persist) before showing the implementation. |
| `s08-store` | `ch3` | `code` | **Mechanism in code** | Grounded in `src/store.mjs` lines `19–37`, matching each beat's `focus` and `note` to the exact lines just summarized in `steps`. |
| `s09-paths` | `ch3` | `compare` | **Tradeoff comparison** | Places `GET redirect` (`left`) next to `POST shorten` (`right`), then `both`, clarifying why reads never touch disk. |
| `s10-guard` | `ch3` | `callout` | **Sharp edge** | Spotlights the `1 MB` `MAX_BODY_BYTES` stream guard that aborts oversized payloads with HTTP 413 before `JSON.parse`. |
| `s11-recap` | `ch4` | `recap` | **Recap** | Distills the service into four memorable points plus a concrete `next` action (`npm test` inside `sample-repo`). |

### Key Takeaway from the Demo

Notice the rhythm: **never put two heavy `code` scenes back-to-back without a structural bridge**. `s06-router` (`code`) is preceded by `s05-flow` (`diagram`), and `s08-store` (`code`) is preceded by `s07-collision` (`steps`) and followed by `s09-paths` (`compare`) and `s10-guard` (`callout`). Every scene stays grounded in real files and focuses on a single idea.
