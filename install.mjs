#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getVoiceSetupPlan } from './plugin/lib/voice/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_PLUGIN_DIR = path.join(__dirname, 'plugin');
const MARKER_FILENAME = '.live-explainer-install.json';
const PLACEHOLDER = '{{SKILL_DIR}}';

const HOSTS = [
  {
    id: 'claude',
    flag: '--claude',
    label: 'Claude Code',
    detectRel: '.claude',
    targetRels: [path.join('.claude', 'skills', 'live-explainer')],
  },
  {
    id: 'codex',
    flag: '--codex',
    label: 'Codex',
    detectRel: '.codex',
    targetRels: [path.join('.codex', 'skills', 'live-explainer')],
  },
  {
    id: 'antigravity',
    flag: '--antigravity',
    label: 'Antigravity',
    detectRel: '.gemini',
    // Antigravity has two front ends that look in different folders: the `agy` CLI lists skills
    // from ~/.gemini/skills, and the desktop app lists them from ~/.agents/skills.
    targetRels: [
      path.join('.gemini', 'skills', 'live-explainer'),
      path.join('.agents', 'skills', 'live-explainer'),
    ],
  },
];

function formatUsage() {
  return [
    'Usage: node install.mjs [host flags] [options]',
    '',
    'Host flags (at least one required):',
    '  --claude        Install to <home>/.claude/skills/live-explainer',
    '  --codex         Install to <home>/.codex/skills/live-explainer',
    '  --antigravity   Install to <home>/.gemini/skills/live-explainer (agy CLI)',
    '                  and <home>/.agents/skills/live-explainer (desktop app)',
    '  --all           Install to all three hosts',
    '',
    'Options:',
    '  --dry-run       Show planned actions without writing or deleting files',
    '  --uninstall     Remove previously installed skill folders',
    '  --link          Symlink plugin/ instead of copying (leaves source files untouched)',
    '  --force         Allow overwriting or removing an unmanaged target folder',
    '  --home DIR      Override home directory (default: os.homedir())',
    '  --help          Show this help message',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    claude: false,
    codex: false,
    antigravity: false,
    all: false,
    dryRun: false,
    uninstall: false,
    link: false,
    force: false,
    help: false,
    homeDir: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--claude') opts.claude = true;
    else if (arg === '--codex') opts.codex = true;
    else if (arg === '--antigravity') opts.antigravity = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--link') opts.link = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--home') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('--home requires a directory path');
      }
      opts.homeDir = path.resolve(next);
    } else if (arg.startsWith('--home=')) {
      const val = arg.slice('--home='.length);
      if (!val) throw new Error('--home requires a directory path');
      opts.homeDir = path.resolve(val);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function readPluginVersion() {
  try {
    const raw = fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function getLinkMarkerPath(targetPath) {
  return path.join(path.dirname(targetPath), MARKER_FILENAME);
}

function inspectTarget(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, isSymlink: false, managed: false, mode: null };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(targetPath);
    const resolvedLink = path.resolve(path.dirname(targetPath), linkTarget);
    let sourceReal = SOURCE_PLUGIN_DIR;
    try {
      sourceReal = fs.realpathSync(SOURCE_PLUGIN_DIR);
    } catch {
      // Fallback to absolute path comparison
    }
    let resolvedReal = resolvedLink;
    try {
      resolvedReal = fs.realpathSync(targetPath);
    } catch {
      // Broken symlink
    }
    const isOurLink =
      resolvedLink === SOURCE_PLUGIN_DIR ||
      resolvedLink === sourceReal ||
      resolvedReal === sourceReal;
    const hasLinkMarker = fs.existsSync(getLinkMarkerPath(targetPath));
    const managed = isOurLink && hasLinkMarker ? true : isOurLink;
    return {
      exists: true,
      isSymlink: true,
      managed,
      mode: managed ? 'link' : 'foreign-symlink',
      linkTarget: resolvedLink,
    };
  }

  if (st.isDirectory()) {
    const markerPath = path.join(targetPath, MARKER_FILENAME);
    const hasMarker = fs.existsSync(markerPath);
    return {
      exists: true,
      isSymlink: false,
      managed: hasMarker,
      mode: hasMarker ? 'copy' : 'unmanaged-dir',
    };
  }

  return {
    exists: true,
    isSymlink: false,
    managed: false,
    mode: 'unmanaged-file',
  };
}

function detectHosts(homeDir) {
  return HOSTS.map((host) => {
    const detectPath = path.join(homeDir, host.detectRel);
    const detected = fs.existsSync(detectPath);
    const targets = host.targetRels.map((rel) => {
      const targetPath = path.join(homeDir, rel);
      const target = inspectTarget(targetPath);
      return { targetPath, installed: target.managed, installMode: target.managed ? target.mode : null };
    });
    return {
      id: host.id,
      label: host.label,
      flag: host.flag,
      detected,
      targetPath: targets[0].targetPath,
      targetPaths: targets.map((t) => t.targetPath),
      installed: targets.every((t) => t.installed),
      installMode: targets.every((t) => t.installed) ? targets[0].installMode : null,
    };
  });
}

function copyDirFiltered(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === '__pycache__') continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      const linkVal = fs.readlinkSync(srcPath);
      fs.symlinkSync(linkVal, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function replacePlaceholderInFile(filePath, skillDir) {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.includes(PLACEHOLDER)) return false;
  const updated = content.replaceAll(PLACEHOLDER, skillDir);
  fs.writeFileSync(filePath, updated, 'utf8');
  return true;
}

function replacePlaceholders(targetPath) {
  const replaced = [];
  if (replacePlaceholderInFile(path.join(targetPath, 'SKILL.md'), targetPath)) {
    replaced.push('SKILL.md');
  }
  const refsDir = path.join(targetPath, 'references');
  if (fs.existsSync(refsDir)) {
    for (const entry of fs.readdirSync(refsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        if (replacePlaceholderInFile(path.join(refsDir, entry.name), targetPath)) {
          replaced.push(`references/${entry.name}`);
        }
      }
    }
  }
  return replaced;
}

function removeTarget(targetPath, info) {
  if (info.isSymlink) {
    fs.unlinkSync(targetPath);
    const linkMarker = getLinkMarkerPath(targetPath);
    if (info.managed && fs.existsSync(linkMarker)) {
      fs.unlinkSync(linkMarker);
    }
  } else {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    console.error('');
    console.error(formatUsage());
    console.log(JSON.stringify({ ok: false, error: 'invalid-args', message: err.message }));
    process.exit(1);
  }

  if (opts.help) {
    console.error(formatUsage());
    console.log(JSON.stringify({ ok: true, help: true }));
    process.exit(0);
  }

  const homeDir = opts.homeDir ?? os.homedir();
  const detected = detectHosts(homeDir);

  const selectedHosts = HOSTS.filter(
    (h) => opts.all || (h.id === 'claude' && opts.claude) || (h.id === 'codex' && opts.codex) || (h.id === 'antigravity' && opts.antigravity)
  );

  if (selectedHosts.length === 0) {
    console.error(`Home directory: ${homeDir}`);
    console.error('Detected hosts:');
    for (const d of detected) {
      const mark = d.detected ? 'detected' : 'not found';
      const inst = d.installed ? ` (installed via ${d.installMode})` : '';
      console.error(`  - ${d.label} (${d.flag}): ${mark}${inst} -> ${d.targetPaths.join(', ')}`);
    }
    console.error('');
    console.error(formatUsage());
    console.log(
      JSON.stringify({
        ok: false,
        error: 'no-host-selected',
        homeDir,
        detected,
      })
    );
    process.exit(2);
  }

  if (!opts.uninstall && !fs.existsSync(SOURCE_PLUGIN_DIR)) {
    const message = `Source plugin directory not found: ${SOURCE_PLUGIN_DIR}`;
    console.error(`Error: ${message}`);
    console.log(JSON.stringify({ ok: false, error: 'missing-source', message }));
    process.exit(1);
  }

  const version = readPluginVersion();
  const results = [];
  let hasRefusal = false;

  const selectedTargets = selectedHosts.flatMap((host) => host.targetRels.map((rel) => ({ host, rel })));

  for (const { host, rel } of selectedTargets) {
    const targetPath = path.join(homeDir, rel);
    const info = inspectTarget(targetPath);

    if (opts.uninstall) {
      if (!info.exists) {
        console.error(`[${host.id}] Not installed at ${targetPath}`);
        results.push({ host: host.id, target: targetPath, status: 'absent' });
        continue;
      }
      if (!info.managed && !opts.force) {
        hasRefusal = true;
        const reason = `Existing target has no ${MARKER_FILENAME} marker; pass --force to remove`;
        console.error(`[${host.id}] Refused: ${targetPath} (${reason})`);
        results.push({ host: host.id, target: targetPath, status: 'refused', reason });
        continue;
      }
      if (opts.dryRun) {
        console.error(`[${host.id}] [dry-run] Would remove ${targetPath}`);
        results.push({ host: host.id, target: targetPath, status: 'would-uninstall', dryRun: true });
        continue;
      }
      removeTarget(targetPath, info);
      console.error(`[${host.id}] Uninstalled ${targetPath}`);
      results.push({ host: host.id, target: targetPath, status: 'uninstalled' });
      continue;
    }

    // Install / Link
    if (info.exists && !info.managed && !opts.force) {
      hasRefusal = true;
      const reason = `Existing target has no ${MARKER_FILENAME} marker; pass --force to overwrite`;
      console.error(`[${host.id}] Refused: ${targetPath} (${reason})`);
      results.push({ host: host.id, target: targetPath, status: 'refused', reason });
      continue;
    }

    const mode = opts.link ? 'link' : 'copy';
    if (opts.dryRun) {
      const action = info.exists ? 'would-overwrite' : opts.link ? 'would-link' : 'would-install';
      console.error(`[${host.id}] [dry-run] ${action} (${mode}) at ${targetPath}`);
      results.push({ host: host.id, target: targetPath, status: action, mode, dryRun: true });
      continue;
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (info.exists) {
      removeTarget(targetPath, info);
    }

    if (opts.link) {
      // Symlink directly to plugin/ and store marker beside the symlink so source plugin/ stays untouched.
      fs.symlinkSync(SOURCE_PLUGIN_DIR, targetPath, 'dir');
      const linkMarkerPath = getLinkMarkerPath(targetPath);
      fs.writeFileSync(
        linkMarkerPath,
        JSON.stringify(
          {
            name: 'live-explainer',
            version,
            host: host.id,
            mode: 'link',
            target: targetPath,
            source: SOURCE_PLUGIN_DIR,
            installedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      const linkNote =
        'Symlinked to plugin/; {{SKILL_DIR}} stays unexpanded in source SKILL.md and references (CLI is scripts/live-explainer in the SKILL.md folder)';
      console.error(`[${host.id}] Linked ${targetPath} -> ${SOURCE_PLUGIN_DIR} (marker: ${linkMarkerPath}; ${linkNote})`);
      results.push({
        host: host.id,
        target: targetPath,
        status: 'linked',
        mode: 'link',
        linkedTo: SOURCE_PLUGIN_DIR,
        skillDirReplaced: false,
        markerPath: linkMarkerPath,
        note: linkNote,
      });
    } else {
      copyDirFiltered(SOURCE_PLUGIN_DIR, targetPath);
      const replacedFiles = replacePlaceholders(targetPath);
      const cliPath = path.join(targetPath, 'scripts', 'live-explainer');
      if (fs.existsSync(cliPath)) {
        fs.chmodSync(cliPath, 0o755);
      }
      const markerPath = path.join(targetPath, MARKER_FILENAME);
      fs.writeFileSync(
        markerPath,
        JSON.stringify(
          {
            name: 'live-explainer',
            version,
            host: host.id,
            mode: 'copy',
            source: SOURCE_PLUGIN_DIR,
            installedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      console.error(`[${host.id}] Installed to ${targetPath}`);
      results.push({
        host: host.id,
        target: targetPath,
        status: info.exists ? 'updated' : 'installed',
        mode: 'copy',
        skillDirReplaced: true,
        replacedFiles,
        markerPath,
      });
    }
  }

  // The default narrator needs a one-time setup; point at it unless it is already done.
  const placed = results.find((r) => ['installed', 'updated', 'linked'].includes(r.status));
  const stateHome = process.env.LIVE_EXPLAINER_HOME || path.join(homeDir, '.live-explainer');
  const voicePlan = getVoiceSetupPlan();
  const voiceReady = fs.existsSync(path.join(stateHome, 'voices', voicePlan.engine, 'runtime.json'));
  const voiceSetup =
    !opts.uninstall && !opts.dryRun && placed && !voiceReady
      ? path.join(placed.target, 'scripts', voicePlan.command)
      : null;
  if (voiceSetup) {
    console.error(
      `[voice] ${voicePlan.label} is the default narrator. Set it up once (${voicePlan.sizeLabel}): ${voiceSetup}`
    );
  }

  const summary = {
    ok: !hasRefusal,
    action: opts.uninstall ? 'uninstall' : opts.link ? 'link' : 'install',
    dryRun: opts.dryRun,
    homeDir,
    results,
    ...(voiceSetup ? { voiceSetup } : {}),
  };
  console.log(JSON.stringify(summary));
  process.exit(hasRefusal ? 1 : 0);
}

main();
