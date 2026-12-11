# Troubleshooting Error and Warning Codes

Every quality-gate error and warning returns `{ code, path, message, hint }`, where `path` is a JSON pointer into the scene (for example `/items/2/text`) and `hint` explains how to fix it.

The gate runs stages in strict order and stops at the first stage that produces errors. The first three take no time, so their problems are reported together:

1. `schema.*`
2. `text.*`
3. `grounding.*`
4. `voice.*` and `pacing.*`
5. `layout.*`

When a batch fails on scene *N*, scene *N* is `rejected` and scenes after it are `skipped`; a skipped scene with content problems of its own lists them in `errors`. Fix scene *N* and re-submit it together with the `skipped` scenes using `{{SKILL_DIR}}/scripts/live-explainer add -`.

---

## 1. Schema Errors (`schema.*`)

| Code | Cause | How to fix |
|---|---|---|
| `schema.invalid-object` | Scene payload is not a JSON object | Pass a JSON object (or array of objects) with `chapter`, `type`, and `beats`. |
| `schema.unknown-field` | Unexpected property (often a typo) on a scene, outline chapter, or `add` envelope | Remove the unknown key; run `{{SKILL_DIR}}/scripts/live-explainer schema <type>` to check allowed fields. |
| `schema.missing-field` | Required field is missing | Add the missing field named in `path` and `message`. |
| `schema.invalid-type` | Wrong JSON type (e.g., string instead of array or integer) | Match the field type in [scene-types.md](scene-types.md). |
| `schema.invalid-id` | `id` does not match `^[a-z0-9-]{1,40}$` | Use lowercase letters, digits, and hyphens only (`1`–`40` chars), or omit `id` to auto-assign. |
| `schema.duplicate-id` | Scene `id` already exists in the film (or batch) | Pick a new unique `id`, or use `replace <id> -` to update the existing scene. |
| `schema.unknown-chapter` | `chapter` does not match any outline chapter `id` | Use an existing outline chapter `id`, or update the outline with `outline -`. |
| `schema.unknown-scene-type` | `type` is not one of the 10 supported types | Use `title`, `section`, `bullets`, `code`, `filetree`, `diagram`, `steps`, `compare`, `callout`, or `recap`. |
| `schema.too-long` | String or array exceeds its limit | Shorten the string (counted in Unicode code points) or reduce array items. |
| `schema.too-short` | String or array is below its minimum | Add content to meet the minimum length or item count. |
| `schema.range` | Integer or number is outside its valid bounds | Adjust the numeric value (e.g., `source.start >= 1`, `end >= start`, `section.number` 0–999). |
| `schema.word-count` | `beats[].say` has fewer than `4` or more than `45` words | Rewrite the beat narration to 4–45 spoken words (aim for 12–35). |
| `schema.invalid-enum` | Value is not one of the allowed enum literals | Use an allowed value (`diagram.direction`: `lr`/`tb`; `diagram.nodes[].kind`: `module`/`service`/`store`/`external`/`actor`/`file`; `compare` beat `show`: `left`/`right`/`both`). |
| `schema.invalid-ref` | Beat `focus`/`reveal` or edge `from`/`to` names a nonexistent target, or line focus is outside `source`/`snippet` bounds | Fix the referenced `nodeId`, file path, or line range `[a, b]`. |
| `schema.duplicate-value` | Duplicate node `id`, filetree `path`, or duplicate node reveal across beats | Ensure node IDs and filetree paths are unique, and each diagram node is revealed by exactly one beat. |
| `schema.beat-count` | Beat count does not match items/steps/points rule | For `bullets`, `steps`, and `recap`, supply either `N` beats (one per item) or `N + 1` beats (intro beat first). For `section`, supply 1 beat; for `title`/`callout`, 1–2 beats. |
| `schema.missing-coverage` | Not all diagram nodes were revealed, or `compare` never showed both sides | Ensure every diagram node appears in one beat's `reveal`, and `compare` beats show both `left` and `right` (or `both`). |
| `schema.control-char` | `code.snippet.text` or other schema-checked string contains forbidden control chars | Strip NUL and control characters. |

---

## 2. Text Errors and Warnings (`text.*`)

| Code | Severity | Cause | How to fix |
|---|---|---|---|
| `text.newline` | Error | Display text contains `\n`, `\r`, or Unicode line separators | Collapse display strings onto a single line. |
| `text.control-char` | Error | Display text or `say` contains ASCII control chars or invisible/bidi format controls (`\p{Cf}`, `U+202E`, `U+200B`, etc.) | Remove non-printable, zero-width, and bidirectional control characters. |
| `text.whitespace` | Error | Display text has leading or trailing spaces | Trim whitespace around the string. |
| `text.markdown` | Error | Display text uses headings (`#`), bold (`**`), italic (`*`/`_`), lists, blockquotes, links, or fenced code blocks | Use plain prose; only `` `inline code` `` backticks are allowed. |
| `text.emoji` | Warning | Display text contains emoji | Prefer plain technical words. |
| `text.ellipsis` | Warning | Display text ends with `...` | Write a complete phrase instead of trailing off. |

---

## 3. Grounding Errors and Warnings (`grounding.*`)

| Code | Severity | Cause | How to fix |
|---|---|---|---|
| `grounding.no-root` | Error | Scene cites `code.source`, `filetree.entries`, or `diagram.nodes[].file` without `--root` | Start the film with `--root /path/to/repo`, or use `code.snippet` for illustrative code. |
| `grounding.invalid-path` | Error | Empty, NUL-containing, or malformed path | Provide a valid relative path inside `--root`. |
| `grounding.path-traversal` | Error | Path uses `..` segments or escapes root lexically | Reference the file cleanly relative to `--root`. |
| `grounding.outside-root` | Error | Absolute path resolves outside `--root` | Only reference files inside the film's `--root` directory. |
| `grounding.symlink-escape` | Error | Symlink inside `--root` resolves to a target outside `--root` | Point only to real files stored within `--root`. |
| `grounding.sensitive` | Error | Path matches sensitive files (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `*.keystore`, `*secret*`, `*credential*`, or `.git/`, `.ssh/`, `.aws/`, `.gnupg/`) | Never cite secret or VCS internal files; explain config shape with an illustrative `snippet` instead. |
| `grounding.not-found` | Error | Referenced file or directory does not exist under `--root` | Verify the exact path on disk. |
| `grounding.not-directory` | Error | A `filetree` entry ends with `/` (indicating a directory) but points to a regular file | Remove the trailing `/` or point to a real directory. |
| `grounding.not-regular-file` | Error | `code.source.file` points to a directory or non-regular file | Point `code.source.file` at a regular text source file. |
| `grounding.file-too-large` | Error | `code.source.file` exceeds `1 MB` | Choose a smaller source file. |
| `grounding.binary-file` | Error | `code.source.file` contains NUL bytes | Only cite UTF-8 text source files. |
| `grounding.invalid-utf8` | Error | `code.source.file` is not valid UTF-8 | Only cite valid UTF-8 source files. |
| `grounding.line-range` | Error | `start` or `end` is out of bounds (`1 <= start <= end <= lineCount`) or exceeds `24` lines | Check the file's real line count and slice to `<= 24` lines. |
| `grounding.line-too-long` | Error | A line in the cited range exceeds `92` columns (tabs expanded to 2 spaces); error `path` points at `/source` | Use the line range named in `hint`, which fits, and keep every `focus` inside it. |
| `grounding.bidi-control` | Error | A line read from disk in `code.source` contains bidirectional or format control characters; error `path` points at `/source` | Pick a narrower `start`/`end` range or inspect the source file for hidden bidi characters. |
| `grounding.identifier-not-shown` | Warning | `code` beat `say` or `note` quotes `` `identifier` `` that does not appear in the displayed lines | Align the quoted identifier with the visible lines, or widen `source` slightly. |

---

## 4. Voice and Pacing Errors and Warnings (`voice.*`, `pacing.*`)

Voice settings (`--voice`, `--voice-name`, `--rate`) are fixed at `start` and cannot be changed mid-film; to switch voices, run `{{SKILL_DIR}}/scripts/live-explainer stop` and `start` a new film.

Phonon is the default narrator. If `doctor` shows `tts.phonon.installed: false`, run `{{SKILL_DIR}}/scripts/live-explainer setup-voice --yes` once (about 80 MB); until then `auto` uses Kokoro if it is set up, then macOS `say`, then `none`. If `tts.phonon.supported` is `false`, `tts.phonon.reason` says why, and the same command installs Kokoro instead (about 340 MB, needs `uv`).

Only for Kokoro: if narration is falling behind playback, check `tts.kokoro.device` in `doctor`. On an Apple Silicon Mac it should be `gpu`; if it is `cpu`, `tts.kokoro.gpu.reason` says why, and running `{{SKILL_DIR}}/scripts/live-explainer setup-voice --voice kokoro --yes` again prepares the GPU. On a CPU-only machine, set `LIVE_EXPLAINER_KOKORO_WORKERS` (1–4) or `LIVE_EXPLAINER_KOKORO_THREADS` (1–16) before `start`.

| Code | Severity | Cause | How to fix |
|---|---|---|---|
| `voice.speakable` | Warning | Narration contains a raw URL, hex hash/UUID, or file path deeper than 3 segments | Refer to endpoints, hashes, or modules by role/name in spoken words. |
| `voice.empty-text` | Error | Beat text becomes empty after stripping backticks/formatting | Provide spoken prose in `beats[].say`. |
| `voice.suspicious-duration` | Error | Synthesized WAV is empty, `< 25 ms/char`, or `> 220 ms/char` (even after one retry) | Rewrite the beat into normal English words without strange punctuation or abbreviations. |
| `voice.synthesis-failed` | Error | TTS engine failed or timed out while synthesizing audio | Send the scene again once. If it repeats, run `{{SKILL_DIR}}/scripts/live-explainer doctor` to inspect TTS status, and run `{{SKILL_DIR}}/scripts/live-explainer setup-voice --yes` to repair and re-test it; to use another engine (such as `--voice say` or `--voice none`), `stop` and `start` a new film. |
| `voice.engine-unavailable` | Error | Selected `--voice` engine (`phonon`, `kokoro`, `say`, `command`) or Phonon `--voice-name` is not available | Run `{{SKILL_DIR}}/scripts/live-explainer setup-voice --yes` for Phonon (add `--voice kokoro` for Kokoro), check the voice names with `doctor --voices`, or `stop` and `start` a new film with an available `--voice` (`auto` or `none`). |
| `voice.setup-failed` | Error | `setup-voice --yes` could not finish; `step` says where (`download`, `environment`, or `verify`) and `message` says why | `download`: check the network and run it again (finished files are kept). `environment` (Kokoro only): install `uv` (https://docs.astral.sh/uv/) and run it again. `verify`: the voice does not run on this machine, for example because the processor is too old; try `setup-voice --voice kokoro --yes`. If that fails too, carry on with the fallback voice and show the user the `message`. |
| `voice.invalid-command` | Error | `LIVE_EXPLAINER_TTS_CMD` is invalid JSON or missing `{text_file}` / `{out}` | Set `LIVE_EXPLAINER_TTS_CMD` to a JSON string array containing `{text_file}` and `{out}`. |
| `pacing.too-long` | Error | Assembled scene duration exceeds `45.0 s` (`45000 ms`) | Split the scene into two focused scenes or tighten beat narration. |
| `pacing.too-short` | Error | Assembled scene duration is under `2.5 s` (`2500 ms`) | Add a short clarifying sentence to meet the minimum duration. |
| `pacing.beat-too-long` | Warning | A single beat exceeds `16.0 s` (`16000 ms`) | Split that beat into two shorter beats for better visual rhythm. |

---

## 5. Layout Errors (`layout.*`)

Layout checks run in headless Chrome at `1920x1080` at every caption chunk time, beat end, and just before the scene fade-out. Errors on `code.source` lines report `path: "/source"` (never `/source/text`). Layout rejections merge issues per field and cap at 5 errors.

| Code | Cause | How to fix |
|---|---|---|
| `layout.overflow` | Text overflows its box (`scrollWidth > clientWidth` or `scrollHeight > clientHeight`) | Shorten the text at `path` or reduce item/point count. |
| `layout.clipped` | An element is clipped by an ancestor with `overflow: hidden/clip` | Shorten text or split content across two scenes. |
| `layout.offstage` | Element extends outside the `1920x1080` safe area (`x: 120..1800`, `y: 96..910`) | Shorten labels, reduce diagram node count, or simplify the scene. |
| `layout.overlap` | Two checked boxes overlap by more than `2 px` | Shorten labels or use fewer nodes/items so elements have breathing room. |
| `layout.small-text` | Computed font size is under `24 px` (`22 px` for `code`) | Shorten long lines so templates do not need to shrink below readable sizes. |
| `layout.low-contrast` | Text contrast ratio is below `4.5:1` | Report a theme/template issue if standard fields trigger this. |
| `layout.unavailable` | Infrastructure failure: Chrome is installed, but headless layout check timed out (`8 s`) or crashed twice | Retry the `add` call once; if it still fails, check Chrome with `{{SKILL_DIR}}/scripts/live-explainer doctor` and tell the user plainly. |

---

## 6. Film-Level Finish Errors and Warnings (`finish.*`)

| Code | Severity | Cause | How to fix |
|---|---|---|---|
| `finish.empty-film` | Error | Film has 0 ready scenes | Add at least a `title` scene and chapter scenes before running `finish`. |
| `finish.missing-chapter` | Error | An outline chapter has 0 ready scenes | Add at least one scene for that chapter, or update the outline via `outline -`. |
| `finish.first-not-title` | Error | Scene 0 is not `type: "title"` | Start the film with a `title` scene (or pass `--force` only if intentional). |
| `finish.last-not-recap` | Warning | Final scene is not `type: "recap"` | Add a closing `recap` scene summarizing key takeaways. |
| `finish.duration-too-short` | Warning | Total film duration is under `45 s` | Expand explanations or add missing walkthrough detail. |
| `finish.duration-too-long` | Warning | Total film duration exceeds `12 min` | Tighten narration or trim redundant scenes. |
| `finish.repeated-type` | Warning | More than 3 scenes of the same `type` appear in a row | Vary visual templates (`diagram`, `code`, `steps`, `callout`) to keep pacing engaging. |
| `finish.chapter-too-long` | Warning | A single chapter exceeds `4 min` | Split the chapter into two focused chapters in the outline. |

---

## 7. Daemon, Server, CLI, and Export Errors

- **Daemon not running / stale PID**: Run `{{SKILL_DIR}}/scripts/live-explainer list` to see films and daemon status. If a film's daemon crashed or timed out after `LIVE_EXPLAINER_IDLE_MINUTES` (default `30`), `export` can still render an existing film offline, or start a fresh session with `start`.
- **`film.already-finished`**: Once `finish` succeeds, `add`, `replace`, `remove`, `outline`, and `note` are locked. Run `export` or `start` a new film.
- **`outline.chapter-in-use` / outline & film metadata limits**: Film `title` (`<= 60`), `subtitle` (`<= 110`), and outline chapter `title` (`<= 48`) and `summary` (`<= 140`) must pass text & bidi rules. `outline` cannot remove a chapter that already has ready scenes, and renaming a chapter with ready scenes re-runs layout checks on those scenes (refusing the update if any fails).
- **`add` envelope** (`{ "title"?, "subtitle"?, "outline"?, "note"?, "scenes": [...] }`): if any field other than `scenes` is invalid, nothing is applied and no scene is checked. `details` lists every problem; fix them and send the whole envelope again. Besides the `schema.*`, `text.*`, `outline.*`, and `note.*` codes, an envelope can return:

| Code | Cause | How to fix |
|---|---|---|
| `film.title-locked` | The envelope changes `title` or `subtitle` after the film already has ready scenes | Leave `title` and `subtitle` out of the envelope and send it again. |
| `add.empty-input` | There are no scenes, and no other envelope field to apply | Send at least one scene, or an envelope with a `title`, `subtitle`, `outline`, or `note`. |

- **`note.too-long` / `note.invalid-type`**: Keep `note` strings to `<= 80` characters.
- **`forbidden.host` / `unauthorized`**: The daemon accepts only `127.0.0.1:<port>` or `localhost:<port>` `Host` headers and requires the `0600` bearer token from `$LIVE_EXPLAINER_HOME/films/<id>/token` for control requests.
- **`export.missing-chrome` / `export.missing-ffmpeg` / `EXPORT_MISSING_CHROME` / `EXPORT_MISSING_FFMPEG`**: MP4 export requires both Google Chrome and `ffmpeg`. Run `{{SKILL_DIR}}/scripts/live-explainer doctor` to verify both paths (or set `LIVE_EXPLAINER_CHROME` / `LIVE_EXPLAINER_FFMPEG`).
- **`EXPORT_FFMPEG_FAILED` / `EXPORT_EMPTY_FILM` / `EXPORT_INVALID_ARGS`**: Ensure the film has at least one ready scene, `--fps` is positive, and `--out` points to a writable `.mp4` path.
