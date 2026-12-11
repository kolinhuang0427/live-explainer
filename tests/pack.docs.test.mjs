import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCliArgs } from '../plugin/lib/cli.mjs';
import { createGate, validateAddEnvelope } from '../plugin/lib/gate/index.mjs';
import { getSchemaOutput, SCENE_TYPES } from '../plugin/lib/gate/schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const CLI_BIN = path.join(PLUGIN_DIR, 'scripts', 'live-explainer');

const DOC_FILES = [
  'plugin/SKILL.md',
  'plugin/references/scene-types.md',
  'plugin/references/storytelling.md',
  'plugin/references/troubleshooting.md',
  'README.md',
];

function splitShellWords(line) {
  // Strip trailing heredoc/redirection such as `<<'EOF'` or `<<EOF`
  const cleaned = line.replace(/\s*<<-?\s*['"]?[A-Za-z0-9_]+['"]?\s*$/, '').trim();
  const tokens = [];
  let current = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function extractLiveExplainerCommands(markdown) {
  const commands = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceLang = '';
  let inHeredoc = null;

  const isCliToken = (tok) =>
    tok === 'live-explainer' ||
    tok.endsWith('/live-explainer') ||
    tok === '{{SKILL_DIR}}/scripts/live-explainer';

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLang = fenceMatch[1].trim().toLowerCase();
      } else {
        inFence = false;
        fenceLang = '';
        inHeredoc = null;
      }
      continue;
    }

    if (inFence) {
      if (inHeredoc) {
        if (line.trim() === inHeredoc) {
          inHeredoc = null;
        }
        continue;
      }
      if (fenceLang === 'bash' || fenceLang === 'sh' || fenceLang === 'zsh' || fenceLang === '') {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const heredocMatch = trimmed.match(/<<-?\s*['"]?([A-Za-z0-9_]+)['"]?\s*$/);
        const tokens = splitShellWords(trimmed);
        if (tokens.length > 0 && isCliToken(tokens[0])) {
          commands.push({ line: idx + 1, raw: trimmed, args: tokens.slice(1) });
        }
        if (heredocMatch) {
          inHeredoc = heredocMatch[1];
        }
      }
      continue;
    }

    // Inline code spans outside fenced blocks
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const span = m[1].trim();
      const tokens = splitShellWords(span);
      if (tokens.length > 0 && isCliToken(tokens[0])) {
        commands.push({ line: idx + 1, raw: span, args: tokens.slice(1) });
      }
    }
  }

  return commands;
}

describe('docs & packaging consistency', () => {
  it('plugin/.claude-plugin/plugin.json and the marketplace listing describe the same plugin', () => {
    const raw = fs.readFileSync(path.join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8');
    const manifest = JSON.parse(raw);
    assert.equal(manifest.name, 'live-explainer');
    assert.equal(typeof manifest.version, 'string');
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.length >= 20);
    assert.equal(typeof manifest.author.name, 'string');
    assert.equal(manifest.license, 'MIT');
    assert.deepEqual(manifest.skills, ['./']);

    const listing = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
    assert.deepEqual(listing.plugins.map((p) => p.name), [manifest.name]);
    assert.equal(path.resolve(ROOT, listing.plugins[0].source), PLUGIN_DIR);
  });

  it('plugin/SKILL.md is strictly under 300 lines with required frontmatter and CLI guidance', () => {
    const skillPath = path.join(PLUGIN_DIR, 'SKILL.md');
    const content = fs.readFileSync(skillPath, 'utf8');
    const lines = content.split(/\r?\n/);
    assert.ok(lines.length < 300, `SKILL.md has ${lines.length} lines (must be < 300)`);
    assert.match(content, /^---\r?\nname:\s*live-explainer\r?\n/);
    assert.match(content, /\ndescription:\s*.+/);
    assert.match(content, /\nargument-hint:\s*<what to explain>/);
    assert.ok(content.includes('{{SKILL_DIR}}/scripts/live-explainer'));
    assert.ok(content.includes('scripts/live-explainer'));
    assert.ok(content.includes('status'));
    assert.ok(content.includes('outline'));
    assert.ok(content.includes('layout.unavailable'));
    assert.ok(content.includes('advice'));
    assert.match(content, /cannot change/i);
    assert.equal(content.includes('Three moving parts'), false);
    assert.ok(content.includes('Export MP4'));
    assert.ok(content.includes('snapshot'));
    assert.ok(content.includes('doctor --voices'));
    assert.ok(content.includes('grounding.not-directory'));
    assert.ok(content.includes('playedMs'));
    assert.match(content, /note.*cleared/i);
    // Time to first frame depends on these instructions: open the player first, and pace by `pace`.
    assert.match(content, /\*\*first action\*\* is `start`/);
    assert.ok(content.indexOf('start --title') < content.indexOf('add -'));
    assert.ok(content.includes('pace.urgency'));

    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('Export MP4'));
    assert.ok(readme.includes('snapshot'));
    assert.ok(readme.includes('doctor --voices'));
  });

  it('the opening example in SKILL.md passes the content checks, and every scene type is described there', async () => {
    const content = fs.readFileSync(path.join(PLUGIN_DIR, 'SKILL.md'), 'utf8');
    const envelope = JSON.parse(/add - <<'EOF'\n([\s\S]*?)\nEOF/.exec(content)[1]);
    assert.deepEqual(validateAddEnvelope(envelope).errors, []);
    const film = { title: 'Example', outline: envelope.outline, scenes: [] };
    const gate = createGate({ film });
    for (const scene of envelope.scenes) {
      const check = await gate.checkScene(scene, { contentOnly: true });
      assert.deepEqual(check, { ok: true, errors: [], warnings: [] }, scene.id);
    }
    for (const type of SCENE_TYPES) assert.ok(content.includes(`| \`${type}\` |`), `format table lacks "${type}"`);
  });

  it('every live-explainer command quoted across SKILL.md, references/*.md, and README.md parses cleanly', () => {
    let totalCommands = 0;

    for (const rel of DOC_FILES) {
      const full = path.join(ROOT, rel);
      assert.ok(fs.existsSync(full), `Missing doc file: ${rel}`);
      const md = fs.readFileSync(full, 'utf8');
      const cmds = extractLiveExplainerCommands(md);

      for (const cmd of cmds) {
        totalCommands++;
        if (cmd.args.length === 0) continue; // bare binary path mention
        assert.doesNotThrow(
          () => parseCliArgs(cmd.args),
          `${rel}:${cmd.line} failed CLI parse for: ${cmd.raw}`
        );
      }
    }

    assert.ok(totalCommands >= 10, `Expected >= 10 documented commands, found ${totalCommands}`);
  });

  it('plugin/references/scene-types.md matches live schema output and all 10 examples', () => {
    const md = fs.readFileSync(path.join(PLUGIN_DIR, 'references', 'scene-types.md'), 'utf8');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-schema-doc-'));
    try {
      const cliRaw = execFileSync(CLI_BIN, ['schema'], {
        env: { ...process.env, LIVE_EXPLAINER_HOME: tmpHome },
        encoding: 'utf8',
      });
      const cliSchema = JSON.parse(cliRaw.trim());
      const directSchema = getSchemaOutput();
      assert.deepEqual(cliSchema, directSchema);

      const jsonBlocks = [];
      for (const m of md.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)) {
        jsonBlocks.push(JSON.parse(m[1]));
      }

      assert.equal(jsonBlocks.length, SCENE_TYPES.length);
      for (const type of SCENE_TYPES) {
        const docExample = jsonBlocks.find((b) => b.type === type);
        assert.ok(docExample, `Missing JSON example for scene type "${type}" in scene-types.md`);
        assert.deepEqual(docExample, cliSchema.types[type].example);
      }

      // Check common numeric limits are documented
      assert.ok(md.includes(String(cliSchema.common.beats.max)));
      assert.ok(md.includes(String(cliSchema.common.say.minWords)));
      assert.ok(md.includes(String(cliSchema.common.say.maxWords)));
      assert.ok(md.includes(String(cliSchema.common.say.maxChars)));
      assert.ok(md.includes(String(cliSchema.common.durationMs.min)));
      assert.ok(md.includes(String(cliSchema.common.durationMs.max)));
      assert.ok(md.includes(String(cliSchema.common.durationMs.warnBeatMax)));
      assert.ok(md.includes(String(cliSchema.common.outlineChapters.max)));
      assert.ok(md.includes(String(cliSchema.common.noteMaxChars)));

      // Check every type heading and key numeric limit appears in its section
      for (let i = 0; i < SCENE_TYPES.length; i++) {
        const type = SCENE_TYPES[i];
        const headingRe = new RegExp(`## \\d+\\. \`${type}\``);
        assert.match(md, headingRe, `Missing section heading for "${type}"`);
        const sectionStart = md.search(headingRe);
        const nextSection = i + 1 < SCENE_TYPES.length
          ? md.search(new RegExp(`## \\d+\\. \`${SCENE_TYPES[i + 1]}\``))
          : md.length;
        const sectionText = md.slice(sectionStart, nextSection);

        const limits = cliSchema.types[type].limits;
        const collectNums = (obj) => {
          const nums = [];
          for (const v of Object.values(obj)) {
            if (typeof v === 'number') nums.push(v);
            else if (v && typeof v === 'object' && !Array.isArray(v)) nums.push(...collectNums(v));
          }
          return nums;
        };
        for (const num of collectNums(limits)) {
          assert.ok(
            sectionText.includes(String(num)),
            `scene-types.md section "${type}" missing limit number ${num}`
          );
        }
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('plugin/references/troubleshooting.md documents core gate error codes', () => {
    const md = fs.readFileSync(path.join(PLUGIN_DIR, 'references', 'troubleshooting.md'), 'utf8');
    const requiredCodes = [
      'schema.unknown-field',
      'schema.beat-count',
      'schema.missing-coverage',
      'text.newline',
      'text.markdown',
      'grounding.no-root',
      'grounding.path-traversal',
      'grounding.symlink-escape',
      'grounding.sensitive',
      'grounding.not-directory',
      'grounding.bidi-control',
      'grounding.identifier-not-shown',
      'voice.suspicious-duration',
      'voice.speakable',
      'pacing.too-long',
      'pacing.too-short',
      'pacing.beat-too-long',
      'layout.overflow',
      'layout.clipped',
      'layout.offstage',
      'layout.overlap',
      'layout.small-text',
      'layout.low-contrast',
      'layout.unavailable',
      'finish.empty-film',
      'finish.missing-chapter',
      'finish.first-not-title',
      'finish.last-not-recap',
      'film.title-locked',
      'add.empty-input',
    ];
    for (const code of requiredCodes) {
      assert.ok(md.includes(code), `troubleshooting.md missing error code "${code}"`);
    }
    assert.match(md, /fixed at `start` and cannot be changed mid-film/i);
  });
});
