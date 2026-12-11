/**
 * Respell technical terms so that Phonon says them the way developers do.
 *
 * Phonon reads whole words, not phonemes, so it slurs unfamiliar initialisms ("HMAC" became "hmax",
 * "WAL" became "while"). Hyphenated letters ("W-A-L") are read out reliably. Every respelling here
 * was chosen by transcribing the result, not by how it looks.
 */

// Runs after speakable(), which has already split camelCase ("SQLite" arrives as "SQ Lite").
const RESPELL = new Map([
  ['SQ Lite', 'S-Q-L-ite'],
  ['Postgre SQL', 'post-gres'],
  ['Postgres', 'post-gres'],
  ['Redis', 'Reddis'],
  ['HMAC', 'H-mac'],
  ['SHA 256', 'S-H-A two fifty-six'],
  ['SHA256', 'S-H-A two fifty-six'],
  ['sha256', 'S-H-A two fifty-six'],
  ['I O', 'I-O'],
  ['VS Code', 'V-S Code'],
  ['CORS', 'cores'],
  ['TOML', 'Tom-el'],
  ['JSONL', 'JSON lines'],
  ['NGINX', 'engine X'],
  ['nginx', 'engine X'],
  ['kubectl', 'cube control'],
  ['sudo', 'sue-doo'],
  ['npm', 'N-P-M'],
  ['src', 'source'],
  ['stdin', 'standard in'],
  ['stdout', 'standard out'],
  ['stderr', 'standard error'],
  ['stdio', 'standard I-O'],
  ['stdlib', 'standard library'],
  ['kwargs', 'keyword args'],
  ['asyncio', 'async I-O'],
  ['pytest', 'pie-test'],
  ['zsh', 'Z-shell'],
  ['cwd', 'C-W-D'],
  ['tmp', 'temp'],
  ['req', 'request'],
  // Ordinary words it stumbles over
  ['retries', 'ree tries'],
  ['Retries', 'Ree tries'],
  ['retried', 'ree-tried'],
  ['deduplication', 'dee-duplication'],
  ['Deduplication', 'Dee-duplication'],
  ['deduplicates', 'dee-duplicates'],
]);

// "server.mjs" needs a spoken dot, and its ending spelled out
const FILE_ENDINGS = { json: 'JSON', yaml: 'yaml', yml: 'yaml', toml: 'Tom-el', go: 'go', sh: 'S-H' };
const FILE_ENDING_RE = /(?<=\w)\.(mjs|cjs|jsx?|tsx?|json|ya?ml|toml|css|html|py|rs|go|rb|md|sql|sh|env)\b(?!\.?\w)/g;

// Initialisms that arrive in lower case from names such as user_id or byUrl
const LOWER_CASE_RE = /(?<![\w.])(api|db|id|pii|url)(s?)(?!\w|\.\w)/gi;

// Initialisms with a vowel. Those without one (HTTP, CSS, JWT) are recognised by that alone, and any
// other capitals are left as a word (JSON, REST, RAM) or as emphasis ("NOT every request").
const INITIALISMS = new Set(
  (
    'ABI ACL AI API APK AOT AST AWS CI CLI CPU DAO EC ECS EKS EOF ERP ETL EU FAQ GPU IAM IDE ID IO IOT IP IPC ISO ' +
    'LRU NPU OCR ORM OS PII QA SEO SLA SLO SSE TPU UAT UDP UI UK UPC URI URL US USA USB UTC UTF UUID UX WAL'
  ).split(' ')
);
const NOT_INITIALISMS = new Set(['DR', 'HMM', 'MR', 'MRS', 'MS', 'NTH', 'SHH', 'ST', 'VS']);
// After a number these are units, which Phonon already expands ("5 MB").
const UNITS = new Set(['KB', 'MB', 'GB', 'TB', 'PB', 'KHZ', 'MHZ', 'GHZ', 'HZ', 'MS', 'KM', 'CM', 'MM', 'KG']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RESPELL_RE = new RegExp(
  `(?<!\\w)(?:${[...RESPELL.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|')})(?!\\w)`,
  'g'
);

/**
 * @param {string} text output of speakable()
 * @returns {string}
 */
export function pronounce(text) {
  return String(text)
    .replace(/(?<![A-Za-z])([A-Z]{2,5}s?)-(?=\w)/g, '$1 ') // "WAL-mode", "GPT-5"
    .replace(/(?<=\w)-(?=[A-Z]{2,5}s?(?![A-Za-z]))/g, ' ') // "X-API"
    .replace(RESPELL_RE, (term) => RESPELL.get(term))
    .replace(FILE_ENDING_RE, (_, ending) => ` dot ${FILE_ENDINGS[ending] ?? [...ending.toUpperCase()].join('-')}`)
    .replace(LOWER_CASE_RE, (_, letters, plural) => [...letters.toUpperCase()].join('-') + plural.toLowerCase())
    .replace(/\b(port )(\d\d)([1-9]\d)\b/gi, '$1$2 $3') // "port 8787" is "eighty-seven eighty-seven"
    .replace(/(\d\s?)?(?<![A-Za-z-])([A-Z]{2,5})(s?)(?![A-Za-z-])(?=(\d)?)/g, (match, number, letters, plural, digit) => {
      if (number && UNITS.has(letters)) return match;
      const spellOut =
        INITIALISMS.has(letters) || (!/[AEIOUY]/.test(letters) && !NOT_INITIALISMS.has(letters));
      return spellOut ? `${number ?? ''}${[...letters].join('-')}${plural}${digit ? ' ' : ''}` : match;
    });
}
