import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

/**
 * Parse and validate LIVE_EXPLAINER_TTS_CMD JSON argument array.
 * @param {string | undefined} rawEnv
 * @returns {{ configured: boolean, valid: boolean, args?: string[], error?: string }}
 */
export function parseCommandSpec(rawEnv = process.env.LIVE_EXPLAINER_TTS_CMD) {
  if (!rawEnv || !rawEnv.trim()) {
    return { configured: false, valid: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawEnv);
  } catch (err) {
    return {
      configured: true,
      valid: false,
      error: `LIVE_EXPLAINER_TTS_CMD is not valid JSON: ${err.message}`,
    };
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((x) => typeof x === 'string' && x.length > 0)) {
    return {
      configured: true,
      valid: false,
      error: 'LIVE_EXPLAINER_TTS_CMD must be a non-empty JSON array of strings',
    };
  }
  const joined = parsed.join(' ');
  if (!joined.includes('{out}') || !joined.includes('{text_file}')) {
    return {
      configured: true,
      valid: false,
      error: 'LIVE_EXPLAINER_TTS_CMD must include {text_file} and {out} placeholders',
    };
  }
  return { configured: true, valid: true, args: parsed };
}

/**
 * Create the external command TTS engine backed by LIVE_EXPLAINER_TTS_CMD.
 * Never uses a shell; invokes execFile directly with substituted arguments.
 * @param {{ cmdEnv?: string, voiceName?: string, rate?: number }} [opts]
 */
export function createCommandEngine(opts = {}) {
  const rawSpec = opts.cmdEnv ?? process.env.LIVE_EXPLAINER_TTS_CMD;
  const spec = parseCommandSpec(rawSpec);
  if (!spec.configured || !spec.valid) {
    const err = new Error(spec.error || 'LIVE_EXPLAINER_TTS_CMD is not configured');
    err.code = spec.configured ? 'voice.invalid-command' : 'voice.engine-unavailable';
    throw err;
  }

  const cmdTemplate = spec.args;
  const cmdHash = crypto.createHash('sha256').update(String(rawSpec)).digest('hex');
  const voiceName = opts.voiceName || 'command';
  const rate = Number.isFinite(Number(opts.rate)) && Number(opts.rate) > 0 ? Number(opts.rate) : 185;
  const activeChildren = new Set();

  return {
    engine: 'command',
    voiceName,
    rate,
    cmdHash,
    getChildPids() {
      const pids = [];
      for (const proc of activeChildren) {
        if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
          pids.push(proc.pid);
        }
      }
      return pids;
    },
    async synthToRawWav(text, outPath) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-cmd-'));
      const textFile = path.join(tmpDir, 'input.txt');
      try {
        await fs.writeFile(textFile, text, 'utf8');
        const resolved = cmdTemplate.map((arg) =>
          arg
            .replaceAll('{text_file}', textFile)
            .replaceAll('{out}', outPath)
            .replaceAll('{voice}', voiceName)
            .replaceAll('{rate}', String(rate))
        );
        const promise = execFile(resolved[0], resolved.slice(1), { timeout: 30000 });
        if (promise.child) activeChildren.add(promise.child);
        try {
          await promise;
        } finally {
          if (promise.child) activeChildren.delete(promise.child);
        }
        return outPath;
      } catch (err) {
        const wrapped = new Error(`TTS command failed: ${err.message}`);
        wrapped.code = 'voice.synthesis-failed';
        wrapped.cause = err;
        throw wrapped;
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async close() {
      for (const proc of activeChildren) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      activeChildren.clear();
    },
  };
}
