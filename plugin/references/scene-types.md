# Scene Types and Limits

All scene limits are enforced by `lib/gate/schema.mjs` and can be inspected at runtime via:

```bash
{{SKILL_DIR}}/scripts/live-explainer schema
{{SKILL_DIR}}/scripts/live-explainer schema code
```

Character limits count Unicode code points (`codePointLength`). Unknown fields are rejected with `schema.unknown-field`.

## Common Rules (All Types)

- `id` (optional): string matching `^[a-z0-9-]{1,40}$`, unique within the film (auto-assigned as `sNN-<type>` if omitted).
- `chapter` (required): must match an `id` in the film's outline (`1`–`9` chapters).
- `type` (required): one of `title`, `section`, `bullets`, `code`, `filetree`, `diagram`, `steps`, `compare`, `callout`, `recap`.
- `beats` (required): `1`–`8` beats per scene.
- `beats[].say` (required): `4`–`45` words and at most `320` characters.
- Scene pacing: total duration `2500` ms–`45000` ms (`2.5 s`–`45 s`); single beat over `16000` ms (`16 s`) emits a warning.
- Outline `note`: at most `80` characters.

---

## 1. `title`

Opening title card for the film.

- **Fields**:
  - `title`: string (`1`..`60` chars, required)
  - `subtitle`: string (`1`..`110` chars, optional)
  - `kicker`: string (`1`..`40` chars, optional)
- **Beats**: `1`–`2` beats: `[{ say }]`

```json
{
  "id": "s01-title",
  "chapter": "ch1",
  "type": "title",
  "kicker": "Codebase Walkthrough",
  "title": "How TinyURL routes short links",
  "subtitle": "Inside a zero-dependency Node HTTP service in five files",
  "beats": [
    {
      "say": "This walkthrough traces how a tiny Node service creates and resolves short links."
    },
    {
      "say": "We will follow one request from the HTTP server down to the file store."
    }
  ]
}
```

---

## 2. `section`

Chapter divider card; heading comes from the outline title of `chapter`.

- **Fields**:
  - `number`: string (`1`..`16` chars) or integer (`0`..`999`), optional
  - `summary`: string (`1`..`140` chars, optional)
- **Beats**: `1`–`1` beat (`1` beat): `[{ say }]`

```json
{
  "id": "s02-ch2",
  "chapter": "ch2",
  "type": "section",
  "number": "02",
  "summary": "Following an incoming HTTP request through routing, storage, and redirects.",
  "beats": [
    {
      "say": "In chapter two, we trace how incoming requests move from the socket to storage."
    }
  ]
}
```

---

## 3. `bullets`

Heading with 2–5 concise bullet points revealed one per beat.

- **Fields**:
  - `heading`: string (`1`..`60` chars, required)
  - `items`: array[`2`..`5`] of `{ text: string (1..90), detail?: string (1..120) }`
- **Beats**: `items.length` or `items.length + 1` (intro beat): `[{ say }]`

```json
{
  "id": "s03-goals",
  "chapter": "ch1",
  "type": "bullets",
  "heading": "Design constraints of the service",
  "items": [
    {
      "text": "Zero external packages",
      "detail": "Uses only built-in Node HTTP, crypto, and filesystem modules."
    },
    {
      "text": "Append-only JSON log",
      "detail": "Every new short link is flushed to disk immediately."
    },
    {
      "text": "In-memory index",
      "detail": "Lookups stay O(1) without touching the disk on redirects."
    }
  ],
  "beats": [
    {
      "say": "Three deliberate constraints shape every file in this codebase."
    },
    {
      "say": "First, it runs with zero npm dependencies using only Node built-in modules."
    },
    {
      "say": "Second, writes append to a JSON lines log so links survive restarts."
    },
    {
      "say": "Third, an in-memory map serves redirects without reading disk on every hit."
    }
  ]
}
```

---

## 4. `code`

Syntax-highlighted code from a real file (`source`) or illustrative `snippet`.

- **Fields**:
  - `title`: string (`1`..`70` chars, optional; defaults to `file:start-end`)
  - `source`: `{ file: string, start: int >= 1, end: int >= start }` (mutually exclusive with `snippet`)
  - `snippet`: `{ language: string (1..30), text: string }` (mutually exclusive with `source`)
  - Code size limits: at most `24` lines, at most `92` columns per line after expanding tabs (`tabWidth: 2`).
- **Beats**: `1`–`8` beats: `[{ say, focus: [startLine, endLine] | "all", note?: string (1..80) }]`
  - For `source`, `focus` uses real 1-based file line numbers within `[start, end]`. For `snippet`, `focus` uses 1-based snippet line numbers.

```json
{
  "id": "s04-hash",
  "chapter": "ch2",
  "type": "code",
  "title": "Deterministic short code helper",
  "snippet": {
    "language": "javascript",
    "text": "function makeCode(url, attempt = 0) {\n  const input = attempt === 0 ? url : `${url}#${attempt}`;\n  return crypto.createHash(\"sha256\").update(input).digest(\"base64url\").slice(0, 7);\n}"
  },
  "beats": [
    {
      "say": "Short codes come from hashing the target URL with SHA-256 and taking seven characters.",
      "focus": [1, 3],
      "note": "Appends attempt counter on collision"
    },
    {
      "say": "Encoding the digest as base64url avoids slashes and plus signs in URLs.",
      "focus": [3, 3]
    }
  ]
}
```

---

## 5. `filetree`

Directory and file map grounded against paths under the project root.

- **Fields**:
  - `label`: string (`1`..`40` chars, required)
  - `entries`: array[`2`..`14`] of `{ path: string (1..200, must exist under root), note?: string (1..60) }` — entries may be directories as well as files (directories render as folders with or without a trailing slash; a trailing slash on a regular file is rejected with `grounding.not-directory`).
- **Beats**: `1`–`8` beats: `[{ say, focus: string[] | "all" }]`

```json
{
  "id": "s05-tree",
  "chapter": "ch1",
  "type": "filetree",
  "label": "src/",
  "entries": [
    {
      "path": "src/server.mjs",
      "note": "HTTP entry point and lifecycle"
    },
    {
      "path": "src/router.mjs",
      "note": "Matches POST /shorten and GET /:code"
    },
    {
      "path": "src/store.mjs",
      "note": "In-memory map plus append log"
    }
  ],
  "beats": [
    {
      "say": "The entire service lives in three small modules under the source directory.",
      "focus": "all"
    },
    {
      "say": "The server and router parse requests and dispatch them to the store.",
      "focus": ["src/server.mjs", "src/router.mjs"]
    }
  ]
}
```

---

## 6. `diagram`

Layered node-and-edge architecture diagram revealed step by step.

- **Fields**:
  - `heading`: string (`1`..`60` chars, optional)
  - `direction`: `"lr"` | `"tb"` (required)
  - `nodes`: array[`2`..`9`] of `{ id (1..40), label (<=28), sublabel? (<=40), kind?: "module"|"service"|"store"|"external"|"actor"|"file", file? }`
  - `edges`: array[`0`..`12`] of `{ from, to, label? (<=24) }`
- **Beats**: `1`–`8` beats: `[{ say, reveal: nodeId[], focus?: nodeId[] }]`
  - Every node must be revealed by **exactly one** beat. An edge appears automatically once both ends are visible.

```json
{
  "id": "s06-arch",
  "chapter": "ch2",
  "type": "diagram",
  "heading": "Request flow through the service",
  "direction": "lr",
  "nodes": [
    { "id": "client", "label": "HTTP Client", "kind": "actor" },
    { "id": "router", "label": "Router", "sublabel": "Parse & validate", "kind": "module" },
    { "id": "store", "label": "Link Store", "sublabel": "Map + JSONL", "kind": "store" }
  ],
  "edges": [
    { "from": "client", "to": "router", "label": "GET /abc1234" },
    { "from": "router", "to": "store", "label": "lookup(code)" }
  ],
  "beats": [
    {
      "say": "An HTTP client sends a short code request to the router.",
      "reveal": ["client", "router"],
      "focus": ["router"]
    },
    {
      "say": "The router looks up the target URL in the link store.",
      "reveal": ["store"],
      "focus": ["store"]
    }
  ]
}
```

---

## 7. `steps`

Sequential numbered process with 2–6 steps.

- **Fields**:
  - `heading`: string (`1`..`60` chars, required)
  - `steps`: array[`2`..`6`] of `{ title: string (1..40), text: string (1..110) }`
- **Beats**: `steps.length` or `steps.length + 1` (intro beat): `[{ say }]`

```json
{
  "id": "s07-shorten-flow",
  "chapter": "ch2",
  "type": "steps",
  "heading": "How a new link is stored",
  "steps": [
    {
      "title": "Validate URL",
      "text": "Reject anything without an HTTP or HTTPS scheme."
    },
    {
      "title": "Hash and probe",
      "text": "Compute a 7-char digest and increment on collision."
    },
    {
      "title": "Append to log",
      "text": "Write the record to disk before answering 201 Created."
    }
  ],
  "beats": [
    { "say": "Creating a short link follows three synchronous steps." },
    { "say": "First, the handler checks that the target uses HTTP or HTTPS." },
    { "say": "Next, it hashes the URL and probes if another URL already took that code." },
    { "say": "Finally, it appends the entry to the log file before returning the response." }
  ]
}
```

---

## 8. `compare`

Side-by-side comparison of two concepts, paths, or tradeoffs.

- **Fields**:
  - `heading`: string (`1`..`60` chars, required)
  - `left`: `{ title: string (1..30), points: array[1..4] of string (1..70) }`
  - `right`: `{ title: string (1..30), points: array[1..4] of string (1..70) }`
- **Beats**: `1`–`8` beats: `[{ say, show: "left" | "right" | "both" }]`
  - Both `"left"` and `"right"` must be shown by the end of the scene (either explicitly or via `"both"`).

```json
{
  "id": "s08-compare",
  "chapter": "ch3",
  "type": "compare",
  "heading": "Read path versus write path",
  "left": {
    "title": "GET redirect",
    "points": [
      "Reads in-memory Map only",
      "Increments hit counter in RAM",
      "Returns 302 Location header"
    ]
  },
  "right": {
    "title": "POST shorten",
    "points": [
      "Validates URL and body size",
      "Appends JSON line to disk",
      "Returns 201 with short URL"
    ]
  },
  "beats": [
    {
      "say": "Redirects stay entirely in memory so lookups are fast.",
      "show": "left"
    },
    {
      "say": "Writes pay the disk append cost once when creating a link.",
      "show": "right"
    },
    {
      "say": "Keeping those two paths separate keeps the storage layer simple.",
      "show": "both"
    }
  ]
}
```

---

## 9. `callout`

Single bold takeaway or metric.

- **Fields**:
  - `text`: string (`1`..`140` chars, required)
  - `label`: string (`1`..`50` chars, optional)
  - `value`: string (`1`..`8` chars, optional)
- **Beats**: `1`–`2` beats: `[{ say }]`

```json
{
  "id": "s09-callout",
  "chapter": "ch3",
  "type": "callout",
  "value": "1 MB",
  "label": "Default request body limit",
  "text": "Oversized JSON payloads are rejected early before parsing.",
  "beats": [
    {
      "say": "Payloads larger than one megabyte are aborted immediately while reading the request stream."
    }
  ]
}
```

---

## 10. `recap`

Closing summary of 2–4 key takeaways and an optional next step.

- **Fields**:
  - `heading`: string (`1`..`60` chars, required)
  - `points`: array[`2`..`4`] of string (`1`..`80` chars)
  - `next`: string (`1`..`90` chars, optional)
- **Beats**: `points.length` or `points.length + 1` (intro beat): `[{ say }]`

```json
{
  "id": "s10-recap",
  "chapter": "ch3",
  "type": "recap",
  "heading": "What to remember",
  "points": [
    "One HTTP server routes both link creation and redirects.",
    "Deterministic hashes keep repeated URLs idempotent.",
    "An append-only log rebuilds the in-memory map on boot."
  ],
  "next": "Run the test suite to watch collision handling and restarts in action.",
  "beats": [
    { "say": "Here are the three key ideas behind this service." },
    { "say": "One small router dispatches both link creation and redirects." },
    { "say": "Deterministic hashes avoid duplicate short codes for the same URL." },
    { "say": "An append-only JSONL log restores state cleanly whenever the server starts." }
  ]
}
```
