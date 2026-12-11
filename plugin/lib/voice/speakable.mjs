/**
 * Prepare narration text for TTS engines without altering display captions.
 * - Strip backticks
 * - Drop trailing ()
 * - Say "/" as "slash" inside paths
 * - Split snake_case and camelCase into spoken words
 * - Emit warnings for URLs, hex hashes, and paths deeper than 3 segments
 *
 * @param {string} rawText
 * @returns {{ text: string, warnings: Array<{ code: 'voice.speakable', kind: 'url'|'hash'|'deep-path', message: string, hint: string }> }}
 */
export function speakable(rawText) {
  if (typeof rawText !== 'string') {
    return { text: '', warnings: [] };
  }

  const warnings = [];
  const stripped = rawText.replace(/`/g, '');

  // 1. Detect URLs
  const urlRe = /\b(?:https?|ftp):\/\/[^\s"'`)<>]+/gi;
  const urls = stripped.match(urlRe);
  if (urls && urls.length > 0) {
    warnings.push({
      code: 'voice.speakable',
      kind: 'url',
      message: `Narration contains a URL (${urls[0]}), which speaks poorly aloud`,
      hint: 'Describe the destination or endpoint in plain words instead of reading a full URL.',
    });
  }

  // 2. Detect hex hashes / UUIDs (require at least one digit or 0x prefix or UUID dashes so English words like "effaced" are not flagged)
  const uuidRe = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
  const hexRe = /\b(?:0x[0-9a-fA-F]{6,}|(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{7,})\b/g;
  const withoutUrls = stripped.replace(urlRe, ' ');
  const hashMatch = withoutUrls.match(uuidRe)?.[0] || withoutUrls.match(hexRe)?.[0];
  if (hashMatch) {
    warnings.push({
      code: 'voice.speakable',
      kind: 'hash',
      message: `Narration contains a hash or hex ID (${hashMatch}), which speaks poorly aloud`,
      hint: 'Refer to the item by role or name rather than reading out a hex digest or UUID.',
    });
  }

  // 3. Detect paths deeper than 3 segments (outside URLs)
  const pathTokenRe = /(?:^|[\s(["'])(\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?)/g;
  for (const m of withoutUrls.matchAll(pathTokenRe)) {
    const token = m[1];
    const segments = token.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.length > 3) {
      warnings.push({
        code: 'voice.speakable',
        kind: 'deep-path',
        message: `Narration contains a deep file path (${token}, ${segments.length} segments)`,
        hint: 'Name the file or module concisely instead of reading a path deeper than 3 segments.',
      });
      break;
    }
  }

  // Transform text for speech
  let out = stripped;

  // Drop trailing () on calls like createVoice() or foo.bar()
  out = out.replace(/([A-Za-z0-9_$.])\s*\(\)/g, '$1');

  // Paired initialisms are not paths: "I/O" and "CI/CD" are said without the slash
  out = out.replace(/(^|[^\w/.-])([A-Z]{1,4})\/([A-Z]{1,4})(?![\w/]|\.\w)/g, '$1$2 $3');
  out = out.replace(/\band\/or\b/gi, 'and or');

  // Replace "/" inside path-like tokens (leave URL protocols "://" alone except path slashes)
  out = out.replace(
    /(\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?)/g,
    (match, _p1, offset, full) => {
      // Skip protocol separator "http://"
      if (offset >= 2 && full.slice(offset - 2, offset) === ':/') return match;
      return match
        .split('/')
        .filter((part, idx, arr) => {
          // Keep leading slash as "slash" if token started with '/'
          if (idx === 0 && part === '') return true;
          if (idx === arr.length - 1 && part === '') return false;
          return true;
        })
        .map((part) => (part === '' ? '' : part))
        .join(' slash ')
        .replace(/^\s+/, '');
    }
  );

  // If a leading slash path became " slash api slash film", normalize leading "slash "
  out = out.replace(/(^|\s)\/([A-Za-z0-9_.-]+)/g, '$1slash $2');

  // Split snake_case and SCREAMING_SNAKE_CASE into words
  out = out.replace(/_+/g, ' ');

  // Split camelCase and PascalCase into words (e.g. createVoice -> create Voice, HTTPServer -> HTTP Server)
  out = out.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  // A plural initialism stays whole ("APIs", "IDs", "URLs")
  out = out.replace(/([A-Z]+)(?![A-Z]s\b)([A-Z][a-z])/g, '$1 $2');

  // Collapse whitespace
  out = out.replace(/\s+/g, ' ').trim();

  return { text: out, warnings };
}
