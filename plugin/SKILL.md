---
name: live-explainer
description: Generate real-time explainer videos with progressive browser playback, spoken narration, and MP4 export. Use when the user asks to "explain this codebase as a video", "make an explainer video of X", "walk me through this as a video", "turn this architecture into a video", or create a narrated technical walkthrough.
argument-hint: <what to explain>
---

# Live Explainer

Make a narrated, checked explainer film that plays in the browser **while you are still writing it**. The viewer is watching from the first minute, so two things matter: get the opening on screen fast, then stay ahead of playback. Quality is enforced by a gate: a scene that fails any check is never shown.

## CLI Location

```text
{{SKILL_DIR}}/scripts/live-explainer
```

If that still shows a placeholder in double braces, run `scripts/live-explainer` in the folder that holds this file. Every command prints one JSON object on stdout. Pass scene JSON on stdin (`-`) or as a file path. Write the full path out in every command: zsh, the macOS default shell, does not run a command with arguments stored in a variable.

## Workflow

### 1. Start at once, before reading anything

Your **first action** is `start`. Do not run `doctor`, read the reference files or explore the project first: each extra step is time the viewer spends looking at an empty screen.

```bash
{{SKILL_DIR}}/scripts/live-explainer start --title "How Repo X Works" --root /path/to/repo
```

- The player opens, and the narrator and layout checker warm up while you write. Give the user the `url`. If your app has its own browser pane, pass `--no-open` and open the URL there, in the same message as your opening `add`.
- `--title` can be provisional; you can change it in step 2. Leave `--root` out when the topic is not a folder of files.
- With `--root`, the result includes `project`: an `overview` document, the `manifest` and a list of `files`. That is usually all you need for the opening.
- **`voiceSetup`** appears only when no natural-sounding narrator is installed yet. Tell the user it is a one-time download (`voiceSetup.sizeLabel`, usually about 80 MB and under a minute), then run `{{SKILL_DIR}}/scripts/live-explainer setup-voice --yes`, then `stop`, then `start` again. If the user declines or setup fails, carry on and relay `advice` once, so they know why the narration sounds robotic.
- If `capabilities.layoutCheck` is `static` (no Chrome) or `capabilities.tts` is `none` (no voice), say so plainly.
- Voice settings (`--voice`, `--voice-name`, `--rate`) are fixed at `start` and cannot change mid-film. Leave them out unless the user asks for another narrator: `--voice-name juniper` picks another Phonon voice, and `{{SKILL_DIR}}/scripts/live-explainer doctor --voices` lists them all.

### 2. Send the opening right away

From `project` alone (if it is not enough, read at most one or two files, in a single message), send the outline and the first two scenes in **one** `add`: a `title` scene and one overview (`diagram`, `bullets` or `filetree`), about 30–45 seconds of film in total: enough to play while you write the next scenes.

```bash
{{SKILL_DIR}}/scripts/live-explainer add - <<'EOF'
{
  "outline": [
    { "id": "ch1", "title": "What it does" },
    { "id": "ch2", "title": "Following one request" },
    { "id": "ch3", "title": "Limits and recap" }
  ],
  "note": "Reading the request router",
  "scenes": [
    {
      "id": "s01-title", "chapter": "ch1", "type": "title",
      "title": "How Repo X Works",
      "subtitle": "From incoming request to stored result",
      "beats": [
        { "say": "Repo X turns long links into short ones, and it never forgets a single one of them." },
        { "say": "So how does it work? Let's follow one request, from the moment it arrives to the moment it's saved." }
      ]
    },
    {
      "id": "s02-map", "chapter": "ch1", "type": "diagram",
      "heading": "The moving parts", "direction": "lr",
      "nodes": [
        { "id": "client", "label": "HTTP client", "kind": "actor" },
        { "id": "router", "label": "Router", "sublabel": "Parse and validate", "kind": "module" },
        { "id": "store", "label": "Link store", "sublabel": "Map in memory", "kind": "store" },
        { "id": "log", "label": "Log file", "sublabel": "One line per link", "kind": "file" }
      ],
      "edges": [
        { "from": "client", "to": "router", "label": "POST /shorten" },
        { "from": "router", "to": "store", "label": "save" },
        { "from": "store", "to": "log", "label": "append" }
      ],
      "beats": [
        { "say": "Everything starts at the router. It's small, and it has one job: check the request before anything else happens.", "reveal": ["client", "router"] },
        { "say": "If the link is good, it goes to the store, which keeps every link in memory. That's why lookups are instant.", "reveal": ["store"] },
        { "say": "But what happens when the service restarts? The store also writes each new link to a log file, so it can pick up where it left off.", "reveal": ["log"] },
        { "say": "Keep these four pieces in mind. We'll look at each of them up close.", "reveal": [], "focus": ["router", "store", "log"] }
      ]
    }
  ]
}
EOF
```

`add` takes one scene, an array of scenes, or this object (`title`, `subtitle`, `outline`, `note`, `scenes`; all but `scenes` optional). `title` and `subtitle` can only change before the first scene is accepted. Plan **3–7 chapters**: why it exists, the parts, one request or piece of data traced end to end, the two or three mechanisms that matter, limits, recap.

### 3. Stay ahead of playback

Every `add` and `status` returns `pace`. Let `pace.urgency` decide how much to do before the next `add`:

| `urgency` | Film left | What to do next |
|---|---|---|
| `now` | under 20 s, or the viewer is waiting | Send **one** short scene immediately from what you already know. No more reading first. |
| `soon` | 20–60 s | Read one or two files, then send one or two scenes. |
| `ok` | over 60 s | Read properly and write a full chapter (2–4 scenes). This is where depth comes from. |

- **Save round trips.** When your tools allow parallel calls, read the files for the next chapter *in the same message* as the current `add`, so both results come back together.
- Put a `note` in each `add` (up to 80 characters, like "Reading the storage layer"): it tells a waiting viewer what is coming. A note is cleared when the next scene is accepted, so send a new one each time.
- `buffer` has the raw numbers behind `pace`; `playedMs` only advances while a viewer is connected and playing.
- Send scenes as you finish them rather than collecting a large batch. Each one plays as soon as it passes.
- Change the plan at any time by including a new `outline` (a chapter that already has scenes cannot be removed).

**Reading `results`.** A batch stops at the first `rejected` scene; scenes before it are `ready` and must not be sent again. Fix it using `errors[].path`, `message` and `hint`, and resend it together with the `skipped` scenes. Skipped scenes list their own `errors` when they have any, so fix everything in one go.

- `layout.unavailable` is an infrastructure failure, not a scene problem: retry once, then tell the user.
- Give `add` and `replace` a timeout of at least 10 minutes. They normally return within seconds, but a busy machine can be slow. If a call is cut off, do not resend: run `status` and read `scenes` to see what was accepted.
- `{{SKILL_DIR}}/scripts/live-explainer replace <sceneId> -` revises an accepted scene, and `{{SKILL_DIR}}/scripts/live-explainer remove <sceneId>` drops one.

### 4. Finish

End with a `recap` scene. When every chapter has scenes, run:

```bash
{{SKILL_DIR}}/scripts/live-explainer finish
```

Do this promptly: until then the viewer sees the film as still being written. Fix any errors or warnings it reports, then offer an MP4 (the player also has an **Export MP4** button). Exports run on a snapshot of the ready scenes, so they never block you:

```bash
{{SKILL_DIR}}/scripts/live-explainer export --out explainer.mp4
```

When the user is done watching, shut the player down:

```bash
{{SKILL_DIR}}/scripts/live-explainer stop
```

## Scene formats

Every scene has `chapter`, `type`, `beats`, and an optional `id` (lowercase letters, digits, hyphens). Each beat is `{ "say": "..." }` plus the fields below. Numbers are character limits unless stated; unknown fields are rejected.

| `type` | Fields | Beats |
|---|---|---|
| `title` | `title` 60, `subtitle?` 110, `kicker?` 40 | 1–2 |
| `section` | `number?`, `summary?` 140 (heading comes from the chapter title) | exactly 1 |
| `bullets` | `heading` 60, `items`: 2–5 of `{ text 90, detail? 120 }` | one per item, plus an optional intro |
| `steps` | `heading` 60, `steps`: 2–6 of `{ title 40, text 110 }` | one per step, plus an optional intro |
| `diagram` | `heading?` 60, `direction` `"lr"` or `"tb"`, `nodes`: 2–9 of `{ id, label 28, sublabel? 40, kind?, file? }`, `edges`: up to 12 of `{ from, to, label? 24 }` | 1–8, each with `reveal: [nodeId]` (every node revealed exactly once) and optional `focus: [nodeId]` |
| `filetree` | `label` 40, `entries`: 2–14 of `{ path, note? 60 }` (real files or folders under the root; a trailing slash on a file is rejected with `grounding.not-directory`) | 1–8, each with `focus: [path]` or `"all"` |
| `code` | `title?` 70, `source: { file, start, end }` **or** `snippet: { language, text }` | 1–8, each with `focus: [startLine, endLine]` or `"all"`, and optional `note` 80 |
| `compare` | `heading` 60, `left` and `right`: `{ title 30, points: 1–4 of 70 }` | 1–8, each with `show: "left"`, `"right"` or `"both"` (show both sides by the end) |
| `callout` | `text` 140, `label?` 50, `value?` 8 | 1–2 |
| `recap` | `heading` 60, `points`: 2–4 of 80, `next?` 90 | one per point, plus an optional intro |

Node `kind` is `module`, `service`, `store`, `external`, `actor` or `file`. In a `code` scene with `source`, `focus` uses the file's real line numbers; show at most 24 lines, none wider than 92 columns.

## Quality rules

1. **Truth only.** Claim only facts, names, paths and behavior you verified in the project. The opening may stay general; never guess a detail to save time.
2. **Real code via `source`.** Never retype project code into `snippet`, which is for pseudocode and shows an "illustrative" badge. Check the line numbers before you send them.
3. **One idea per scene**, under 45 seconds. Split dense topics instead of cramming. If the user asked for a length, keep to it: `buffer.readyMs` in every result is the film's total so far.
4. **Map before detail.** Show a `diagram` or `filetree` before `code`, so the viewer knows where the code lives.
5. **Write it the way you would say it** to a colleague at the next desk. The voice can only sound as natural as the script. 12–35 words per beat (hard limits: 4–45 words, 320 characters).
   - Use contractions, everyday verbs, "you" and "we". Mix short sentences with longer ones, and now and then ask the question the viewer is thinking, then answer it.
   - One fact per sentence. Say what something does before you name it, and define a term the first time you use it. Leave lists of names, exact numbers and syntax to the screen.
   - Spell technical names normally (`SQLite`, `HMAC`, `APIs`, `port 8787`); the narrator knows how to say them.
   - Written: "Link creation is idempotent: duplicate submissions return the existing code." Spoken: "Shorten the same link twice, and you get the same code back."
6. **Vary the scene types**; more than three of the same in a row is flagged.

## References (only when you need them)

- Full examples of each scene type: [scene-types.md](references/scene-types.md), or run `{{SKILL_DIR}}/scripts/live-explainer schema <type>`
- Narrative arc and a worked example film: [storytelling.md](references/storytelling.md)
- Error codes and fixes: [troubleshooting.md](references/troubleshooting.md), or run `{{SKILL_DIR}}/scripts/live-explainer doctor`
