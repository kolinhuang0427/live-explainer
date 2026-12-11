import { registerScene } from '../runtime.js';

function build({ el, spec, timing, tl, h, safeWidth = 1680, safeHeight = 814 }) {
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  const beats = Array.isArray(spec.beats) ? spec.beats : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];
  const hasIntroBeat = beats.length > steps.length;
  const isHorizontal = steps.length <= 4;

  const wrap = h('div', {
    class: 'lx-steps-stage',
    style: {
      width: `${safeWidth}px`,
      height: `${safeHeight}px`,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
      gap: isHorizontal ? '44px' : '24px',
    },
  });

  const headingText = spec.heading || '';
  const headingEl = h('div', {
    class: 'lx-scene-heading',
    text: h.richText ? undefined : headingText,
    check: 'text',
    path: '/heading',
    style: {
      margin: '0',
      fontFamily: 'var(--lx-font-sans, sans-serif)',
      fontSize: '54px',
      fontWeight: '700',
      lineHeight: '1.12',
      letterSpacing: '-0.02em',
      color: 'var(--lx-text, #E9ECF2)',
      flexShrink: '0',
    },
  });
  if (h.richText) headingEl.appendChild(h.richText(headingText));
  wrap.appendChild(headingEl);
  tl.enter(headingEl, { at: 0, duration: 480, y: 18 });

  const stepItems = [];

  if (isHorizontal) {
    // 2-4 steps: horizontal numbered rail + column cards
    const count = Math.max(1, steps.length);
    const gap = 28;
    const cardW = Math.floor((safeWidth - gap * (count - 1)) / count);

    const railContainer = h('div', {
      class: 'lx-steps-horizontal',
      style: {
        position: 'relative',
        width: `${safeWidth}px`,
        display: 'flex',
        flexDirection: 'column',
        gap: '24px',
      },
    });

    // Numbered rail track
    const trackRow = h('div', {
      style: {
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: `${gap}px`,
        height: '64px',
      },
    });

    const trackLineLeft = Math.round(cardW / 2);
    const trackLineWidth = safeWidth - cardW;
    const trackLine = h('div', {
      style: {
        position: 'absolute',
        left: `${trackLineLeft}px`,
        top: '31px',
        width: `${Math.max(0, trackLineWidth)}px`,
        height: '2px',
        background: 'var(--lx-hairline, rgba(255,255,255,0.14))',
      },
    });
    trackRow.appendChild(trackLine);

    const cardsRow = h('div', {
      style: {
        display: 'flex',
        alignItems: 'stretch',
        gap: `${gap}px`,
      },
    });

    steps.forEach((step, idx) => {
      const badgeWrap = h('div', {
        style: {
          width: `${cardW}px`,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          position: 'relative',
          zIndex: '1',
          willChange: 'opacity, transform',
        },
      });

      const badge = h('div', {
        text: String(idx + 1),
        check: 'text',
        path: `/steps/${idx}/title`,
        style: {
          width: '56px',
          height: '56px',
          borderRadius: '50%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
          fontSize: '26px',
          fontWeight: '700',
          background: 'var(--lx-surface-raised, #1C2433)',
          border: '2px solid var(--lx-hairline, rgba(255,255,255,0.18))',
          color: 'var(--lx-text, #E9ECF2)',
          willChange: 'opacity, transform',
        },
      });
      badgeWrap.appendChild(badge);
      trackRow.appendChild(badgeWrap);

      const titleEl = h('div', {
        text: h.richText ? undefined : step.title,
        check: 'text',
        path: `/steps/${idx}/title`,
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '32px',
          fontWeight: '600',
          lineHeight: '1.2',
          color: 'var(--lx-text, #E9ECF2)',
          overflowWrap: 'break-word',
        },
      });
      if (h.richText) titleEl.appendChild(h.richText(step.title));

      const bodyEl = h('div', {
        check: 'text',
        path: `/steps/${idx}/text`,
        text: h.richText ? undefined : step.text,
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '26px',
          lineHeight: '1.38',
          color: 'var(--lx-muted, #98A2B3)',
          overflowWrap: 'break-word',
        },
      });
      if (h.richText) bodyEl.appendChild(h.richText(step.text));

      const card = h('div', {
        class: 'lx-step-card lx-surface',
        check: 'box',
        path: `/steps/${idx}`,
        style: {
          width: `${cardW}px`,
          padding: '28px 26px',
          boxSizing: 'border-box',
          borderRadius: '16px',
          background: 'var(--lx-surface, #151B28)',
          border: '1.5px solid var(--lx-hairline, rgba(255,255,255,0.08))',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
          willChange: 'opacity, transform',
        },
      }, titleEl, bodyEl);

      cardsRow.appendChild(card);
      stepItems.push({ idx, badge, card, titleEl, bodyEl });
    });

    railContainer.appendChild(trackRow);
    railContainer.appendChild(cardsRow);
    wrap.appendChild(railContainer);
  } else {
    // 5-6 steps: vertical numbered rail
    const count = Math.max(1, steps.length);
    const availH = safeHeight - 92; // heading + gap
    const gap = 12;
    const rowH = Math.max(92, Math.floor((availH - gap * (count - 1)) / count));

    const railContainer = h('div', {
      class: 'lx-steps-vertical',
      style: {
        position: 'relative',
        width: `${safeWidth}px`,
        display: 'flex',
        flexDirection: 'column',
        gap: `${gap}px`,
      },
    });

    const vLineHeight = (count - 1) * (rowH + gap);
    const vLine = h('div', {
      style: {
        position: 'absolute',
        left: '27px',
        top: `${Math.round(rowH / 2)}px`,
        width: '2px',
        height: `${Math.max(0, vLineHeight)}px`,
        background: 'var(--lx-hairline, rgba(255,255,255,0.14))',
      },
    });
    railContainer.appendChild(vLine);

    steps.forEach((step, idx) => {
      const badge = h('div', {
        text: String(idx + 1),
        check: 'text',
        path: `/steps/${idx}/title`,
        style: {
          width: '56px',
          height: '56px',
          borderRadius: '50%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
          fontSize: '26px',
          fontWeight: '700',
          background: 'var(--lx-surface-raised, #1C2433)',
          border: '2px solid var(--lx-hairline, rgba(255,255,255,0.18))',
          color: 'var(--lx-text, #E9ECF2)',
          flexShrink: '0',
          position: 'relative',
          zIndex: '1',
          willChange: 'opacity, transform',
        },
      });

      const titleEl = h('div', {
        text: h.richText ? undefined : step.title,
        check: 'text',
        path: `/steps/${idx}/title`,
        style: {
          width: '410px',
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '28px',
          fontWeight: '600',
          lineHeight: '1.2',
          color: 'var(--lx-text, #E9ECF2)',
          overflowWrap: 'break-word',
          flexShrink: '0',
        },
      });
      if (h.richText) titleEl.appendChild(h.richText(step.title));

      const bodyEl = h('div', {
        check: 'text',
        path: `/steps/${idx}/text`,
        text: h.richText ? undefined : step.text,
        style: {
          flex: '1',
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '25px',
          lineHeight: '1.3',
          color: 'var(--lx-muted, #98A2B3)',
          overflowWrap: 'break-word',
        },
      });
      if (h.richText) bodyEl.appendChild(h.richText(step.text));

      const card = h('div', {
        class: 'lx-step-card lx-surface',
        check: 'box',
        path: `/steps/${idx}`,
        style: {
          flex: '1',
          minHeight: `${rowH}px`,
          padding: '14px 26px',
          boxSizing: 'border-box',
          borderRadius: '14px',
          background: 'var(--lx-surface, #151B28)',
          border: '1.5px solid var(--lx-hairline, rgba(255,255,255,0.08))',
          display: 'flex',
          alignItems: 'center',
          gap: '28px',
          willChange: 'opacity, transform',
        },
      }, titleEl, bodyEl);

      const row = h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '24px',
        },
      }, badge, card);

      railContainer.appendChild(row);
      stepItems.push({ idx, badge, card, titleEl, bodyEl });
    });

    wrap.appendChild(railContainer);
  }

  // Animate step entrance and active step highlighting across beats.
  stepItems.forEach((item) => {
    const enterDelay = item.idx * 60;
    const activeBeatIdx = hasIntroBeat ? item.idx + 1 : item.idx;
    const activeAt = activeBeatIdx === 0 ? 0 : (beatTimes[activeBeatIdx]?.startMs ?? 0);
    const nextBeatIdx = activeBeatIdx + 1;
    const nextAt = nextBeatIdx < beats.length ? (beatTimes[nextBeatIdx]?.startMs ?? null) : null;

    // Initial state: active if step 0 without intro beat, else dimmed to 0.4.
    const startsActive = !hasIntroBeat && item.idx === 0;
    const initCardOpacity = startsActive ? 1 : 0.4;
    const initBadgeOpacity = startsActive ? 1 : 0.45;

    tl.set(item.card, {
      opacity: 0,
      transform: 'translateY(16px)',
      borderColor: startsActive ? '#7CC4FF' : 'rgba(255,255,255,0.08)',
      backgroundColor: startsActive ? '#1C2433' : '#151B28',
    }, { at: 0 });
    tl.set(item.badge, {
      opacity: 0,
      transform: 'translateY(12px)',
      borderColor: startsActive ? '#7CC4FF' : 'rgba(255,255,255,0.18)',
      backgroundColor: startsActive ? 'rgba(124,196,255,0.18)' : '#1C2433',
      color: startsActive ? '#7CC4FF' : '#E9ECF2',
    }, { at: 0 });

    tl.to(item.card, {
      opacity: [0, initCardOpacity],
      transform: ['translateY(16px)', 'translateY(0px)'],
    }, { at: enterDelay, duration: 380, ease: 'out' });
    tl.to(item.badge, {
      opacity: [0, initBadgeOpacity],
      transform: ['translateY(12px)', 'translateY(0px)'],
    }, { at: enterDelay, duration: 380, ease: 'out' });

    if (!startsActive && activeBeatIdx < beats.length) {
      tl.to(item.card, {
        opacity: 1,
        borderColor: '#7CC4FF',
        backgroundColor: '#1C2433',
      }, { at: activeAt, duration: 300, ease: 'out' });
      tl.to(item.badge, {
        opacity: 1,
        borderColor: '#7CC4FF',
        backgroundColor: 'rgba(124,196,255,0.18)',
        color: '#7CC4FF',
      }, { at: activeAt, duration: 300, ease: 'out' });
    }

    if (nextAt !== null) {
      tl.to(item.card, {
        opacity: 0.55,
        borderColor: 'rgba(255,255,255,0.08)',
        backgroundColor: '#151B28',
      }, { at: nextAt, duration: 300, ease: 'out' });
      tl.to(item.badge, {
        opacity: 0.65,
        borderColor: 'rgba(126,224,181,0.55)',
        backgroundColor: '#1C2433',
        color: '#7EE0B5',
      }, { at: nextAt, duration: 300, ease: 'out' });
    }
  });

  el.appendChild(wrap);
}

registerScene('steps', { build });
export { build };
