/**
 * Silent fallback engine ("none"): estimates narration duration without generating audio.
 */
export function createNoneEngine({ voiceName = 'none', rate = 185 } = {}) {
  return {
    engine: 'none',
    voiceName,
    rate,
    async synthBeat(text) {
      const trimmed = typeof text === 'string' ? text.trim() : '';
      const words = trimmed ? trimmed.split(/\s+/).length : 0;
      const durationMs = Math.max(1200, words * 380);
      return { wavPath: null, durationMs };
    },
    getChildPids() {
      return [];
    },
    async close() {},
  };
}
