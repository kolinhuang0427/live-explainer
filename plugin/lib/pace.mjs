/**
 * Turns the film's buffer into plain pacing advice for the agent that is writing it.
 */

export const PACE_NOW_MS = 20_000;
export const PACE_SOON_MS = 60_000;

function secondsLeft(aheadMs) {
  const seconds = Math.floor(aheadMs / 1000);
  return seconds === 1 ? 'About 1 second of film is left' : `About ${seconds} seconds of film are left`;
}

/**
 * @param {{
 *   buffer: { readyMs: number, aheadMs: number, viewer: string },
 *   finished?: boolean,
 *   rejected?: { id?: string | null } | null,
 *   allChaptersCovered?: boolean,
 * }} input `rejected` is the scene the current `add` call had rejected, if any.
 * @returns {{ aheadMs: number, viewer: string, urgency: 'now'|'soon'|'ok', advice: string }}
 */
export function computePace({ buffer, finished = false, rejected = null, allChaptersCovered = false }) {
  const { readyMs, aheadMs, viewer } = buffer;
  if (finished) {
    return {
      aheadMs,
      viewer,
      urgency: 'ok',
      advice: 'The film is finished; nothing more is needed.',
    };
  }

  const isEmpty = readyMs <= 0;
  // A viewer who paused, or who has not connected, is not waiting: only the film left counts for them.
  const isWaiting = viewer === 'holding';

  let urgency = 'ok';
  if (isEmpty || isWaiting || aheadMs < PACE_NOW_MS) urgency = 'now';
  else if (aheadMs < PACE_SOON_MS) urgency = 'soon';

  let situation = secondsLeft(aheadMs);
  if (isEmpty) situation = 'No scene is ready yet';
  else if (isWaiting) situation = 'The viewer has caught up and is waiting';

  let advice;
  if (rejected) {
    const name = rejected.id ? `the rejected scene "${rejected.id}"` : 'the rejected scene';
    const rush = urgency === 'now' ? ', before any more reading' : '';
    advice = `Fix ${name} first and resend it with any skipped scenes${rush}. ${situation}.`;
  } else if (urgency === 'now') {
    advice = `${situation}: send ONE short scene immediately, before any more reading.`;
  } else if (urgency === 'soon') {
    advice = `${situation}: send the next one or two scenes before doing deeper research.`;
  } else {
    advice = `${situation}: there is time to read and write a full chapter (2–4 scenes).`;
  }

  if (allChaptersCovered && !rejected) {
    advice += ' Every chapter in the outline has a scene, so if the film is complete, run `finish` now.';
  }

  return { aheadMs, viewer, urgency, advice };
}
