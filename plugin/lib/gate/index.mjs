/**
 * Quality gate orchestrator (`plugin/lib/gate/index.mjs`).
 * Executes stages 1..5 in strict order and stops at the first stage with errors. The first three
 * (schema, text, grounding) are instant, so a failure in one also reports what the others find.
 */

import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codePointLength, ptr, validateSchema } from './schema.mjs';
import { checkDisplayString, validateNote, validateText } from './text.mjs';
import { isSensitiveRoot, validateGrounding } from './grounding.mjs';
import { runVoiceAndPacing } from './pacing.mjs';

export {
  SCENE_TYPES,
  COMMON_LIMITS,
  TYPE_SCHEMAS,
  EXAMPLES,
  getSchemaOutput,
  validateSchema,
} from './schema.mjs';
export { isSensitiveRoot } from './grounding.mjs';
export { validateNote } from './text.mjs';

export const MAX_LAYOUT_ERRORS = 5;

const LAYOUT_HINTS = Object.freeze({
  'layout.overflow': 'Shorten the text or reduce item count so it fits inside its container.',
  'layout.clipped': 'Shorten the text or split content across two scenes so nothing is clipped.',
  'layout.offstage': 'Shorten labels or simplify layout so everything remains inside the 1920x1080 safe area.',
  'layout.overlap': 'Shorten labels or reduce node/item density so boxes do not overlap.',
  'layout.small-text': 'Shorten long lines or labels so text renders at >= 24px (or >= 22px for code).',
  'layout.low-contrast': 'Adjust scene content or report a theme contrast issue if contrast is below 4.5:1.',
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function validateFilmMetadata({ title, subtitle } = {}) {
  const errors = [];
  const warnings = [];

  if (typeof title !== 'string') {
    errors.push({
      code: 'schema.invalid-type',
      path: '/title',
      message: `Film title must be a string, got ${title === undefined ? 'undefined' : typeof title}.`,
      hint: 'Pass a non-empty --title string (1-60 characters).',
    });
  } else {
    const len = codePointLength(title);
    if (len < 1) {
      errors.push({
        code: 'schema.too-short',
        path: '/title',
        message: 'Film title is empty (0 characters).',
        hint: 'Provide a descriptive film title (1-60 characters).',
      });
    } else {
      if (len > 60) {
        errors.push({
          code: 'schema.too-long',
          path: '/title',
          message: `Film title is ${len} characters, maximum is 60.`,
          hint: 'Shorten the film title to 60 characters or fewer.',
        });
      }
      checkDisplayString('/title', title, errors, warnings);
    }
  }

  if (subtitle !== undefined && subtitle !== null) {
    if (typeof subtitle !== 'string') {
      errors.push({
        code: 'schema.invalid-type',
        path: '/subtitle',
        message: `Film subtitle must be a string, got ${typeof subtitle}.`,
        hint: 'Pass a string (1-110 characters) or omit --subtitle.',
      });
    } else {
      const len = codePointLength(subtitle);
      if (len < 1) {
        errors.push({
          code: 'schema.too-short',
          path: '/subtitle',
          message: 'Film subtitle is empty (0 characters).',
          hint: 'Provide a non-empty subtitle (1-110 characters) or omit --subtitle.',
        });
      } else {
        if (len > 110) {
          errors.push({
            code: 'schema.too-long',
            path: '/subtitle',
            message: `Film subtitle is ${len} characters, maximum is 110.`,
            hint: 'Shorten the film subtitle to 110 characters or fewer.',
          });
        }
        checkDisplayString('/subtitle', subtitle, errors, warnings);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function validateOutline(outline) {
  const errors = [];
  const warnings = [];

  if (!Array.isArray(outline)) {
    errors.push({
      code: 'schema.invalid-type',
      path: '/outline',
      message: 'Outline must be an array of 1 to 9 chapters.',
      hint: 'Pass a JSON array of chapter objects [{ id, title, summary? }].',
    });
    return { ok: false, errors, warnings };
  }

  if (outline.length < 1 || outline.length > 9) {
    errors.push({
      code: outline.length < 1 ? 'schema.too-short' : 'schema.too-long',
      path: '/outline',
      message: `Outline has ${outline.length} chapters, must have 1 to 9.`,
      hint: outline.length < 1 ? 'Add at least 1 chapter to the outline.' : 'Combine chapters so the outline has at most 9.',
    });
    return { ok: false, errors, warnings };
  }

  const seenIds = new Set();
  for (let i = 0; i < outline.length; i++) {
    const ch = outline[i];
    const chPath = ptr('/outline', i);
    if (!isPlainObject(ch)) {
      errors.push({
        code: 'schema.invalid-type',
        path: chPath,
        message: `Outline chapter ${i} must be an object.`,
        hint: 'Use { id, title, summary? } for each chapter.',
      });
      continue;
    }

    for (const key of Object.keys(ch)) {
      if (key !== 'id' && key !== 'title' && key !== 'summary') {
        errors.push({
          code: 'schema.unknown-field',
          path: ptr(chPath, key),
          message: `Unknown field "${key}" on outline chapter ${i}.`,
          hint: 'Allowed chapter fields are id, title, and summary.',
        });
      }
    }

    const idPath = ptr(chPath, 'id');
    if (typeof ch.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(ch.id)) {
      errors.push({
        code: 'schema.invalid-id',
        path: idPath,
        message: `Chapter id ${JSON.stringify(ch.id)} must match ^[a-z0-9-]{1,40}$.`,
        hint: 'Use lowercase letters, digits, and hyphens (e.g. "ch1").',
      });
    } else if (seenIds.has(ch.id)) {
      errors.push({
        code: 'schema.duplicate-id',
        path: idPath,
        message: `Duplicate chapter id "${ch.id}" in outline.`,
        hint: 'Give each chapter a unique id.',
      });
    } else {
      seenIds.add(ch.id);
    }

    const titlePath = ptr(chPath, 'title');
    if (typeof ch.title !== 'string') {
      errors.push({
        code: 'schema.missing-field',
        path: titlePath,
        message: `Chapter ${i} title must be a string.`,
        hint: 'Provide a concise chapter title (1-48 characters).',
      });
    } else {
      const len = codePointLength(ch.title);
      if (len < 1) {
        errors.push({
          code: 'schema.too-short',
          path: titlePath,
          message: `Chapter ${i} title is empty.`,
          hint: 'Provide a non-empty chapter title (1-48 characters).',
        });
      } else {
        if (len > 48) {
          errors.push({
            code: 'schema.too-long',
            path: titlePath,
            message: `Chapter ${i} title is ${len} characters, maximum is 48.`,
            hint: 'Shorten the chapter title to 48 characters or fewer.',
          });
        }
        checkDisplayString(titlePath, ch.title, errors, warnings);
      }
    }

    if (ch.summary !== undefined && ch.summary !== null) {
      const sumPath = ptr(chPath, 'summary');
      if (typeof ch.summary !== 'string') {
        errors.push({
          code: 'schema.invalid-type',
          path: sumPath,
          message: `Chapter ${i} summary must be a string.`,
          hint: 'Provide a string summary (1-140 characters) or omit summary.',
        });
      } else {
        const len = codePointLength(ch.summary);
        if (len < 1) {
          errors.push({
            code: 'schema.too-short',
            path: sumPath,
            message: `Chapter ${i} summary is empty.`,
            hint: 'Provide a non-empty summary (1-140 characters) or omit summary.',
          });
        } else {
          if (len > 140) {
            errors.push({
              code: 'schema.too-long',
              path: sumPath,
              message: `Chapter ${i} summary is ${len} characters, maximum is 140.`,
              hint: 'Shorten the chapter summary to 140 characters or fewer.',
            });
          }
          checkDisplayString(sumPath, ch.summary, errors, warnings);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

const ENVELOPE_KEYS = Object.freeze(['title', 'subtitle', 'outline', 'note', 'scenes']);

/**
 * Validate everything in an `add` envelope except the scenes themselves, reporting all problems at once.
 * @param {any} envelope
 * @param {{ filmTitle?: string }} [opts] `filmTitle` stands in when the envelope changes only the subtitle.
 */
export function validateAddEnvelope(envelope, { filmTitle = '' } = {}) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(envelope) || !Array.isArray(envelope.scenes)) {
    errors.push({
      code: 'schema.invalid-type',
      path: '/scenes',
      message: 'An add envelope must be an object with a "scenes" array.',
      hint: 'Pass { "title"?, "subtitle"?, "outline"?, "note"?, "scenes": [...] }.',
    });
    return { ok: false, errors, warnings };
  }

  const collect = (check) => {
    errors.push(...check.errors);
    warnings.push(...check.warnings);
  };
  const has = (key) => Object.hasOwn(envelope, key);

  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_KEYS.includes(key)) {
      errors.push({
        code: 'schema.unknown-field',
        path: ptr('', key),
        message: `Unknown field "${key}" on the add envelope.`,
        hint: `Allowed envelope fields are ${ENVELOPE_KEYS.join(', ')}; scene fields belong inside "scenes".`,
      });
    }
  }
  if (has('title') || has('subtitle')) {
    collect(
      validateFilmMetadata({
        title: has('title') ? envelope.title : filmTitle,
        subtitle: envelope.subtitle,
      })
    );
  }
  if (has('outline')) collect(validateOutline(envelope.outline));
  if (has('note')) collect(validateNote(envelope.note));

  if (envelope.scenes.length === 0 && Object.keys(envelope).length === 1) {
    errors.push({
      code: 'add.empty-input',
      path: '/scenes',
      message: 'The add envelope has no scenes and nothing else to apply.',
      hint: 'Add at least one scene, or a title, subtitle, outline, or note.',
    });
  }

  return { ok: errors.length === 0, errors, warnings };
}

function cloneSceneContent(spec, sourcePatch, filetreePatch) {
  const cloned = structuredClone(spec);
  delete cloned.id;
  delete cloned.chapter;
  delete cloned.type;
  if (sourcePatch && cloned.source) {
    cloned.source = {
      ...cloned.source,
      text: sourcePatch.text,
      language: sourcePatch.language,
    };
  }
  if (Array.isArray(filetreePatch) && Array.isArray(cloned.entries)) {
    for (let i = 0; i < cloned.entries.length; i++) {
      cloned.entries[i] = {
        ...cloned.entries[i],
        isDir: Boolean(filetreePatch[i]),
      };
    }
  }
  return cloned;
}

function generateSceneId(film, type) {
  const existing = new Set((film?.scenes ?? []).map((s) => s.id));
  const usedRevs = film?.sceneRevCounters && typeof film.sceneRevCounters === 'object'
    ? film.sceneRevCounters
    : {};
  let num = Math.max(
    1,
    Number.isInteger(film?.nextSceneNum) ? film.nextSceneNum : (film?.scenes?.length ?? 0) + 1,
  );
  while (true) {
    const candidate = `s${String(num).padStart(2, '0')}-${type}`;
    if (!existing.has(candidate) && !Object.hasOwn(usedRevs, candidate)) {
      return { id: candidate, nextNum: num + 1 };
    }
    num++;
  }
}

function normalizeLayoutPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  if (rawPath === '/source' || rawPath.startsWith('/source/')) return '/source';
  return rawPath;
}

function hintForLayoutField(fieldPath, primaryCode) {
  if (fieldPath === '/source') {
    return 'Pick a narrower line range (start/end) or split across two code scenes so lines fit comfortably.';
  }
  const nodeMatch = fieldPath.match(/^\/nodes\/(\d+)/);
  if (nodeMatch) {
    return `Shorten label/sublabel on node ${nodeMatch[1]}, or remove/split nodes to reduce diagram density.`;
  }
  const edgeMatch = fieldPath.match(/^\/edges\/(\d+)/);
  if (edgeMatch) {
    return `Shorten edge ${edgeMatch[1]} label or simplify connections to avoid edge overlap.`;
  }
  const itemMatch = fieldPath.match(/^\/items\/(\d+)/);
  if (itemMatch) {
    return `Shorten bullet item ${itemMatch[1]} text or detail, or move an item to another scene.`;
  }
  const stepMatch = fieldPath.match(/^\/steps\/(\d+)/);
  if (stepMatch) {
    return `Shorten step ${stepMatch[1]} title or text, or reduce the number of steps.`;
  }
  const beatMatch = fieldPath.match(/^\/beats\/(\d+)/);
  if (beatMatch) {
    return `Shorten beat ${beatMatch[1]} narration or note so captions and annotations fit cleanly.`;
  }
  const entryMatch = fieldPath.match(/^\/entries\/(\d+)/);
  if (entryMatch) {
    return `Shorten entry ${entryMatch[1]} note or remove extra entries so the file tree fits.`;
  }
  if (fieldPath === '/title' || fieldPath === '/heading' || fieldPath === '/subtitle' || fieldPath === '/summary' || fieldPath === '/text' || fieldPath === '/next') {
    return `Shorten ${fieldPath.slice(1)} so it fits cleanly inside the 1920x1080 safe area.`;
  }
  return LAYOUT_HINTS[primaryCode] || 'Shorten or remove content in this field so it fits cleanly at 1920x1080.';
}

function mergeAndCapLayoutIssues(rawIssues) {
  const byPath = new Map();
  for (const issue of rawIssues) {
    const rawCode = String(issue?.code || 'unknown');
    const code = rawCode.startsWith('layout.') ? rawCode : `layout.${rawCode}`;
    const issuePath = normalizeLayoutPath(issue?.path);
    const detail = String(issue?.detail || issue?.message || code);
    if (!byPath.has(issuePath)) {
      byPath.set(issuePath, { path: issuePath, codes: [code], details: [detail] });
    } else {
      const group = byPath.get(issuePath);
      if (!group.codes.includes(code)) group.codes.push(code);
      if (!group.details.includes(detail)) group.details.push(detail);
    }
  }

  const merged = [];
  for (const group of byPath.values()) {
    const primaryCode = group.codes[0];
    const extraCodes = group.codes.length > 1 ? ` (${group.codes.join(', ')})` : '';
    const detailText = group.details.slice(0, 2).join('; ');
    merged.push({
      code: primaryCode,
      path: group.path,
      message: `${primaryCode} at ${group.path}${extraCodes}: ${detailText}`,
      hint: hintForLayoutField(group.path, primaryCode),
    });
  }

  if (merged.length <= MAX_LAYOUT_ERRORS) {
    return merged;
  }

  const capped = merged.slice(0, MAX_LAYOUT_ERRORS);
  const extraCount = merged.length - MAX_LAYOUT_ERRORS;
  capped[MAX_LAYOUT_ERRORS - 1] = {
    ...capped[MAX_LAYOUT_ERRORS - 1],
    message: `${capped[MAX_LAYOUT_ERRORS - 1].message} (+${extraCount} more field(s) had layout issues)`,
  };
  return capped;
}

function moveFileSync(fsImpl, src, dest) {
  try {
    fsImpl.renameSync(src, dest);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fsImpl.copyFileSync(src, dest);
      fsImpl.unlinkSync(src);
    } else {
      throw err;
    }
  }
}

/**
 * Problems the later content stages would find in a scene that has already failed, so one resend can
 * fix them all. A malformed scene may be impossible to check further; then there is nothing to add.
 */
function furtherContentErrors(spec, film, fs, known) {
  const seen = new Set(known.map((e) => e.path));
  const errors = [];
  for (const validate of [() => validateText(spec), () => validateGrounding(spec, film, fs)]) {
    try {
      for (const error of validate().errors) {
        if (!seen.has(error.path)) errors.push(error);
        seen.add(error.path);
      }
    } catch {
      // too malformed for this stage
    }
  }
  return errors;
}

/**
 * `checkScene(spec, { contentOnly: true })` stops after the instant stages (schema, text, grounding):
 * no narration, no layout check, and no `record`.
 */
export function createGate({ film, voice, layout, fs = nodeFs, stagingDir: defaultStagingDir = null } = {}) {
  return {
    async checkScene(spec, opts = {}) {
      const activeFilm = opts.film ?? film;
      const warnings = [];

      // Stage 1: schema.*
      const schemaErrors = validateSchema(spec, activeFilm, opts);
      if (schemaErrors.length > 0) {
        return {
          ok: false,
          errors: [...schemaErrors, ...furtherContentErrors(spec, activeFilm, fs, schemaErrors)],
          warnings,
        };
      }

      // Stage 2: text.*
      const textResult = validateText(spec);
      warnings.push(...textResult.warnings);
      if (textResult.errors.length > 0) {
        return {
          ok: false,
          errors: [...textResult.errors, ...furtherContentErrors(spec, activeFilm, fs, textResult.errors)],
          warnings,
        };
      }

      // Stage 3: grounding.*
      const groundingResult = validateGrounding(spec, activeFilm, fs);
      warnings.push(...groundingResult.warnings);
      if (groundingResult.errors.length > 0) {
        return { ok: false, errors: groundingResult.errors, warnings };
      }
      if (opts.contentOnly) return { ok: true, errors: [], warnings };

      let id = opts.id ?? spec.id;
      let nextNum = null;
      if (!id) {
        const gen = generateSceneId(activeFilm, spec.type);
        id = gen.id;
        nextNum = gen.nextNum;
      }

      const counters = activeFilm?.sceneRevCounters;
      const prevTrackedRev =
        counters &&
        typeof counters === 'object' &&
        Object.hasOwn(counters, id) &&
        Number.isInteger(counters[id]) &&
        counters[id] >= 0
          ? counters[id]
          : 0;
      const optRev = Number.isInteger(opts.rev) && opts.rev > 0 ? opts.rev : 0;
      const rev = Math.max(optRev, prevTrackedRev + 1);
      const chapterObj = Array.isArray(activeFilm?.outline)
        ? activeFilm.outline.find((ch) => ch.id === spec.chapter)
        : null;
      const meta = {
        filmTitle: activeFilm?.title ?? '',
        chapterTitle: chapterObj?.title ?? spec.chapter,
      };

      const audioDir = opts.audioDir ?? activeFilm?.audioDir;
      let stagingDir = null;
      let stagedOutPath;

      try {
        if (audioDir) {
          const mkdtemp = typeof fs.mkdtempSync === 'function' ? fs.mkdtempSync.bind(fs) : nodeFs.mkdtempSync.bind(nodeFs);
          const baseTmp = opts.stagingDir || defaultStagingDir || os.tmpdir();
          stagingDir = mkdtemp(path.join(baseTmp, 'lx-gate-stage-'));
          stagedOutPath = path.join(stagingDir, `${id}.${rev}.wav`);
        }

        // Stage 4: voice.* + pacing.*
        const pacingResult = await runVoiceAndPacing(spec, voice, { outPath: stagedOutPath });
        warnings.push(...pacingResult.warnings);
        if (pacingResult.errors.length > 0) {
          return { ok: false, errors: pacingResult.errors, warnings };
        }

        const hasAudio = pacingResult.wavPath !== null;
        const audioFile = hasAudio ? `${id}.${rev}.wav` : null;
        const audioUrl = hasAudio ? `/media/${audioFile}` : null;

        const record = {
          id,
          rev,
          chapter: spec.chapter,
          type: spec.type,
          spec: cloneSceneContent(spec, groundingResult.sourcePatch, groundingResult.filetreePatch),
          meta,
          timing: pacingResult.timing,
          audioUrl,
          audioFile,
        };

        // Stage 5: layout.*
        if (layout && typeof layout.check === 'function') {
          let layoutRes;
          try {
            layoutRes = await layout.check(record);
          } catch (err) {
            return {
              ok: false,
              errors: [
                {
                  code: 'layout.unavailable',
                  path: '/',
                  message: `Layout check could not complete: ${err?.message || String(err)}`,
                  hint: 'Verify headless Chrome with `live-explainer doctor` and retry.',
                },
              ],
              warnings,
            };
          }

          if (layoutRes?.unavailable) {
            return {
              ok: false,
              errors: [
                {
                  code: 'layout.unavailable',
                  path: '/',
                  message: `Layout check unavailable: ${layoutRes.error || 'Chrome checker failed'}.`,
                  hint: 'Verify headless Chrome with `live-explainer doctor` and retry.',
                },
              ],
              warnings,
            };
          }

          const issues = Array.isArray(layoutRes?.issues) ? layoutRes.issues : [];
          if (issues.length > 0) {
            return {
              ok: false,
              errors: mergeAndCapLayoutIssues(issues),
              warnings,
            };
          }
        }

        // All 5 stages passed: atomically publish staged WAV into audioDir (A6)
        if (audioDir && pacingResult.wavPath) {
          fs.mkdirSync(audioDir, { recursive: true });
          const finalOutPath = path.join(audioDir, audioFile);
          moveFileSync(fs, pacingResult.wavPath, finalOutPath);
        }

        // Update monotonic scene counters on activeFilm when not dryRun (A2)
        if (!opts.dryRun && activeFilm && typeof activeFilm === 'object') {
          if (nextNum !== null) {
            activeFilm.nextSceneNum = Math.max(activeFilm.nextSceneNum ?? 1, nextNum);
          }
          activeFilm.sceneRevCounters = {
            ...(activeFilm.sceneRevCounters || {}),
            [id]: rev,
          };
        }

        return { ok: true, record, errors: [], warnings };
      } finally {
        if (stagingDir) {
          const rmSync = typeof fs.rmSync === 'function' ? fs.rmSync.bind(fs) : nodeFs.rmSync.bind(nodeFs);
          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup errors
          }
        }
      }
    },

    checkFinish(targetFilm = film) {
      const errors = [];
      const warnings = [];
      const scenes = Array.isArray(targetFilm?.scenes) ? targetFilm.scenes : [];
      const outline = Array.isArray(targetFilm?.outline) ? targetFilm.outline : [];

      if (scenes.length === 0) {
        errors.push({
          code: 'finish.empty-film',
          path: '/scenes',
          message: 'Film has 0 ready scenes.',
          hint: 'Add at least a title scene and chapter content before finishing.',
        });
      }

      for (let i = 0; i < outline.length; i++) {
        const ch = outline[i];
        const count = scenes.filter((s) => s.chapter === ch.id).length;
        if (count === 0) {
          errors.push({
            code: 'finish.missing-chapter',
            path: ptr('/outline', i),
            message: `Outline chapter "${ch.id}" (${ch.title}) has 0 ready scenes.`,
            hint: `Add at least one scene for chapter "${ch.id}" or update the outline.`,
          });
        }
      }

      if (scenes.length > 0 && scenes[0].type !== 'title') {
        errors.push({
          code: 'finish.first-not-title',
          path: '/scenes/0/type',
          message: `First scene is "${scenes[0].type}", expected "title".`,
          hint: 'Start the film with a "title" scene.',
        });
      }

      if (scenes.length > 0) {
        const lastIdx = scenes.length - 1;
        if (scenes[lastIdx].type !== 'recap') {
          warnings.push({
            code: 'finish.last-not-recap',
            path: ptr('/scenes', lastIdx, 'type'),
            message: `Last scene is "${scenes[lastIdx].type}", recommended closing type is "recap".`,
            hint: 'Consider ending the film with a "recap" scene summarizing key takeaways.',
          });
        }

        const totalDurationMs = scenes.reduce((sum, s) => sum + (s?.timing?.durationMs ?? 0), 0);
        if (totalDurationMs < 45000) {
          warnings.push({
            code: 'finish.duration-too-short',
            path: '/scenes',
            message: `Total film duration is ${(totalDurationMs / 1000).toFixed(1)}s (${totalDurationMs} ms), recommended minimum is 45s.`,
            hint: 'Add more explanatory scenes or expand narration.',
          });
        } else if (totalDurationMs > 720000) {
          warnings.push({
            code: 'finish.duration-too-long',
            path: '/scenes',
            message: `Total film duration is ${(totalDurationMs / 60000).toFixed(1)} min (${totalDurationMs} ms), recommended maximum is 12 min.`,
            hint: 'Trim or tighten scenes to keep the film focused under 12 minutes.',
          });
        }

        let runType = null;
        let runLen = 0;
        let runWarned = false;
        for (let i = 0; i < scenes.length; i++) {
          const t = scenes[i].type;
          if (t === runType) {
            runLen++;
            if (runLen > 3 && !runWarned) {
              runWarned = true;
              warnings.push({
                code: 'finish.repeated-type',
                path: ptr('/scenes', i, 'type'),
                message: `More than 3 consecutive "${t}" scenes in a row starting at index ${i - 3}.`,
                hint: 'Vary scene types (e.g. mix diagram, code, callout, or compare) to keep visual rhythm.',
              });
            }
          } else {
            runType = t;
            runLen = 1;
            runWarned = false;
          }
        }

        for (let i = 0; i < outline.length; i++) {
          const ch = outline[i];
          const chMs = scenes
            .filter((s) => s.chapter === ch.id)
            .reduce((sum, s) => sum + (s?.timing?.durationMs ?? 0), 0);
          if (chMs > 240000) {
            warnings.push({
              code: 'finish.chapter-too-long',
              path: ptr('/outline', i),
              message: `Chapter "${ch.id}" lasts ${(chMs / 60000).toFixed(1)} min (${chMs} ms), recommended maximum is 4 min.`,
              hint: `Split chapter "${ch.id}" into smaller chapters or trim scenes.`,
            });
          }
        }
      }

      return { ok: errors.length === 0, errors, warnings };
    },
  };
}
