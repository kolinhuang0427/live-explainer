/**
 * Pinned downloads for the Phonon voice: the `ptts` program for each platform, the English model and
 * its English voices. Everything is fixed to one version and checked by size and SHA-256.
 * Program: MIT or Apache-2.0. Model and voices: Apache-2.0.
 */

const RELEASE = 'https://github.com/gradium-ai/xn-ptts/releases/download/v0.8.4';
const MODEL = 'https://huggingface.co/gradium/phonon-31m-en/resolve/0a1604157a6c659480e779361a61f809451d0d49';
const VOICES = 'https://huggingface.co/gradium/phonon-voices/resolve/bedb08b99d9e5470eb17fc0005b0049c7e54f748/voices';
const VOICE_BYTES = 256136;

/** Archives by `${process.platform}-${process.arch}`. */
export const PHONON_PROGRAMS = {
  'darwin-arm64': {
    name: 'ptts-0.8.4-aarch64-apple-darwin.tar.gz',
    url: `${RELEASE}/ptts-0.8.4-aarch64-apple-darwin.tar.gz`,
    sizeBytes: 8623482,
    sha256: '429d5c89de2e5f51e6223066bc68a5a5ad11dc6fa8a935a83aff4cc1ad6ad2f8',
  },
  'darwin-x64': {
    name: 'ptts-0.8.4-x86_64-apple-darwin.tar.gz',
    url: `${RELEASE}/ptts-0.8.4-x86_64-apple-darwin.tar.gz`,
    sizeBytes: 8876639,
    sha256: '53d445ebd8051db74c0e8eec52cc314267fe1d0bc14c88a932caa50c69627c1a',
  },
  'linux-arm64': {
    name: 'ptts-0.8.4-aarch64-unknown-linux-gnu.tar.gz',
    url: `${RELEASE}/ptts-0.8.4-aarch64-unknown-linux-gnu.tar.gz`,
    sizeBytes: 9201618,
    sha256: '14caf75459589a5c4787495846b8dcdd5e271553ac2783f6cf0cc4f0d3634fcd',
  },
  'linux-x64': {
    name: 'ptts-0.8.4-x86_64-unknown-linux-gnu.tar.gz',
    url: `${RELEASE}/ptts-0.8.4-x86_64-unknown-linux-gnu.tar.gz`,
    sizeBytes: 9482569,
    sha256: '22194d3e5b682cfb1805c857fddcd7eaa6a345bfd84587c7516827c1ed98053d',
  },
  'win32-x64': {
    name: 'ptts-0.8.4-x86_64-pc-windows-msvc.zip',
    url: `${RELEASE}/ptts-0.8.4-x86_64-pc-windows-msvc.zip`,
    sizeBytes: 7909539,
    sha256: '319acbd89c8c924d6ab0b04b5ce1a67e8232141550b2cc391b8dd712a78ae734',
  },
};

export const PHONON_MODEL_FILES = [
  {
    name: 'model.q8.gguf',
    url: `${MODEL}/model.q8.gguf`,
    sizeBytes: 64512352,
    sha256: 'a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae',
  },
  {
    name: 'tokenizer.json',
    url: `${MODEL}/tokenizer.json`,
    sizeBytes: 277967,
    sha256: '691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936',
  },
  {
    name: 'config.json',
    url: `${MODEL}/config.json`,
    sizeBytes: 4634,
    sha256: 'b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85',
  },
];

/** [name, accent, gender, file ID in the voice catalog, sha256] */
const CATALOG = [
  ['zoey', 'American', 'woman', 'NbpkqMVS3CJeq2j8', '97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23'],
  ['juniper', 'American', 'woman', 'NIWIOv5vTi5eRMj8', '444378eb06b7c492b86e8fc7d13e4db1a3c0cf3e68891a960bf6f0a41a13ef35'],
  ['everly', 'American', 'woman', 'vjFyp2BcCyTlUmYb', '958ea94da14f46dd48c7f64adac11ed2ad2aa45f7ccd165dfebab5272664402e'],
  ['harper', 'American', 'woman', '4SZHfMpw-p46Ywgs', '6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123'],
  ['hadley', 'American', 'woman', 'bXwrkHhURL1VFJdG', 'a879938aa9a2df0a8220bdadef88137929f71e887bd91e7db205bd5fa11661d2'],
  ['delia', 'American', 'woman', 'nGzMHMPAWGaJFHOo', 'a0c3dcb91b2247eca56536be9ae8e8becc1c807b1136c5fe101552d6a155b24a'],
  ['easton', 'American', 'man', 'LMDIYE0Oa377Qh6Z', '45c582673cb20edb04ddcca2b5a8865ddfb0a82599efadb269021e87d20fbdd4'],
  ['micah', 'American', 'man', '40QrMVgAxFiUnP9f', '0de1098d1051686a138d068e83ff09deb5053328bc74ec9541a1fdb90bfc24da'],
  ['trevor', 'American', 'man', '0zLApsZfVLLNaEGl', 'dc1341c8937af5534e6bbcc5c0fc5e7c10312229b59061228074f93683fe2261'],
  ['russell', 'American', 'man', '_6Aslh2DxfmnRLmP', 'beae9e4030efce0a935fcb0f807dc0784d598bcaa87ad4aacb047436b1eaa411'],
  ['preston', 'American', 'man', 'qIxlZ7Ei8KvWlyQH', '6e04b84d3ae8751b22bca0a4f63936f9cb648f4f2182b2d0788071ea1c0b68a1'],
  ['miles', 'American', 'man', 'd9XCyhjo4JhkHF1d', 'eab20e4f159b48cfbc01b1885804e24f681f80e7a64f909182763a4e3361bee8'],
  ['maeve', 'British', 'woman', '6PWnV0Nq4wu7RVBT', '56494ee67d533ad227ff0dfd0b1c13ff5aa91f1ad6e596e66c2986ba3005e844'],
  ['freya', 'British', 'woman', 'GgfEkEJtxZR7gnpy', 'eb3cd47418349e618408c16bea7153988b3ad04b41a6033039dd474a9a4dcd23'],
  ['pippa', 'British', 'woman', 'uem82D50GRv2Dwma', 'd41a8f01d6e33450f1ce062d332914da10beee99e585dab531750706f187c48a'],
  ['elodie-rose', 'British', 'woman', 'y9bQqIDnyxwqK01t', '21eade9d83b2e66b9364e1b6cd999a3a6704c000a71f27f34e05ace5cdfd58bb'],
  ['imogen', 'British', 'woman', 'gDT1nz7Ie36ZhL-C', '1980ab3c35fa98a25b5f3b5e643fd852e14ca8a12a4a26b06aaf1abf2a8c68b1'],
  ['lottie', 'British', 'woman', 'm9MxpY6IUGXtWp76', 'a906ebf17e43fded12b3d6bd077abb2df33bc86eff51c1beeb82e5d416527db3'],
  ['bryony', 'British', 'woman', 'gfP44RlHwr2kEwk7', 'bcc207a73b7885e45b49ab633d3377a10158292e3a7cef9cd6764ad107f1cb9b'],
  ['alfie', 'British', 'man', 'X6NceqF285Gr04gb', '4de75497fff3030168e8aa6dca23ffeb332b1bc8c25d0bf3507ceadac953ae9c'],
  ['hugh', 'British', 'man', 'YyKcxPG7iIgS3jsK', '3169d74b47a54d1eb15e4c243f56393abe9fe90c7e1c308ecf96ee67618b152a'],
  ['edwin', 'British', 'man', 'zUCxzrOrugTSis03', 'ff1d0735b8b45710462b1d1f846da040f970c6eb62c7c2f36dbfb8e5bde74f1e'],
  ['spencer', 'British', 'man', 'JOW0vchyswkQUMDS', 'cc9ac1107b0ffce282374a19beb7bfa95847724e6b7afbac991b4ae4277d5e6d'],
  ['toby', 'British', 'man', 'dME3IWyZBvmh1n1q', '09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc'],
  ['teddy', 'British', 'man', 'Zn7g6NxLqXlJb7Qi', 'baea0ea9506f3237a5ebfc61afb7c72dbd189c5603b199ef42fbb00dbda379e0'],
];

export const PHONON_VOICES = CATALOG.map(([name, accent, gender]) => ({ name, accent, gender }));

export const PHONON_VOICE_FILES = CATALOG.map(([name, , , id, sha256]) => ({
  name: `voices/${name}.safetensors`,
  url: `${VOICES}/${id}.safetensors`,
  sizeBytes: VOICE_BYTES,
  sha256,
}));
