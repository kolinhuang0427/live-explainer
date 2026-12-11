import { registerScene } from '../runtime.js';
import { tokenize, tokensToSpans } from '../lib/highlight.js';

function isLineFocused(focus, lineNum) {
  if (focus === 'all') return true;
  if (Array.isArray(focus) && focus.length === 2) {
    return lineNum >= focus[0] && lineNum <= focus[1];
  }
  return false;
}

function chooseCodeMetrics(lines, hasNotes) {
  const count = lines.length;
  const maxCols = lines.reduce((m, l) => Math.max(m, l.length), 0);

  if (count <= 15 && maxCols <= (hasNotes ? 56 : 70)) {
    return { fontSize: 30, lineHeight: 1.38 };
  }
  if (count <= 19 && maxCols <= (hasNotes ? 68 : 84)) {
    return { fontSize: 26, lineHeight: 1.32 };
  }
  return { fontSize: 22, lineHeight: 1.26 };
}

function inferLanguage(filePath) {
  if (!filePath || typeof filePath !== 'string') return 'plain';
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const map = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
    ts: 'ts', tsx: 'ts',
    py: 'python',
    go: 'go',
    rs: 'rust',
    java: 'java',
    c: 'c', h: 'c',
    cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
    json: 'json',
    yml: 'yaml', yaml: 'yaml',
    sh: 'bash', bash: 'bash', zsh: 'bash',
    html: 'html', htm: 'html', svg: 'html', xml: 'html',
    css: 'css', scss: 'css',
  };
  return map[ext] || 'plain';
}

function build({ el, spec, timing, tl, h, safeWidth = 1680, safeHeight = 814 }) {
  const isSnippet = Boolean(spec.snippet && !spec.source);
  const rawText = isSnippet ? spec.snippet?.text || '' : spec.source?.text || '';
  const language = isSnippet
    ? spec.snippet?.language || 'plain'
    : spec.source?.language || inferLanguage(spec.source?.file);
  const startLine = isSnippet ? 1 : Number(spec.source?.start || 1);
  const codePath = isSnippet ? '/snippet' : '/source';

  const expandedLines = String(rawText)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\t/g, '  '));

  const beats = Array.isArray(spec.beats) ? spec.beats : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];
  const hasNotes = beats.some((b) => typeof b.note === 'string' && b.note.trim().length > 0);
  const { fontSize, lineHeight } = chooseCodeMetrics(expandedLines, hasNotes);

  const noteWidth = 290;
  const noteGap = 24;
  const maxCols = expandedLines.reduce((m, l) => Math.max(m, l.length), 0);
  const codeWindowWidth = hasNotes
    ? safeWidth - noteWidth - noteGap
    : maxCols > 76
      ? safeWidth
      : Math.min(safeWidth, 1480);

  const rootWrap = h('div', {
    class: 'lx-code-stage',
    style: {
      position: 'relative',
      width: `${safeWidth}px`,
      height: `${safeHeight}px`,
      display: 'flex',
      alignItems: 'center',
      justifyContent: hasNotes ? 'flex-start' : 'center',
    },
  });

  // Compute approximate line geometry for leader line vertical alignment.
  const titleBarH = 56;
  const bodyPadY = 16;
  const linePxH = Math.round(fontSize * lineHeight * 100) / 100;
  const totalWindowH = Math.min(safeHeight, titleBarH + bodyPadY * 2 + expandedLines.length * linePxH + 4);
  const windowTop = Math.max(0, (safeHeight - totalWindowH) / 2);

  const codeWindow = h('div', {
    class: 'lx-code-window lx-surface-raised',
    check: 'box',
    path: isSnippet ? '/snippet' : '/source',
    style: {
      width: `${codeWindowWidth}px`,
      maxHeight: `${safeHeight}px`,
      background: 'var(--lx-surface-raised, #1C2433)',
      border: '1px solid var(--lx-hairline, rgba(255,255,255,0.08))',
      borderRadius: '16px',
      overflow: 'hidden',
      boxSizing: 'border-box',
      boxShadow: '0 24px 64px rgba(0, 0, 0, 0.45)',
      willChange: 'opacity, transform',
    },
  });

  const defaultTitle = isSnippet
    ? `${language !== 'plain' ? language : 'code'} snippet`
    : `${spec.source?.file || 'file'}:${startLine}-${startLine + expandedLines.length - 1}`;
  const titleText = spec.title || defaultTitle;

  const titleChildren = [
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        minWidth: '0',
        flex: '1',
      },
    },
      h('span', {
        style: {
          width: '10px',
          height: '10px',
          borderRadius: '50%',
          background: 'var(--lx-accent, #7CC4FF)',
          opacity: '0.75',
          flexShrink: '0',
        },
      }),
      h('span', {
        text: titleText,
        check: 'text',
        path: spec.title ? '/title' : codePath,
        style: {
          fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
          fontSize: '24px',
          lineHeight: '1.25',
          color: 'var(--lx-text, #E9ECF2)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
      })
    ),
  ];

  if (isSnippet) {
    titleChildren.push(
      h('span', {
        class: 'lx-badge',
        text: 'illustrative',
        check: 'text',
        path: '/snippet',
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '24px',
          lineHeight: '1.1',
          padding: '4px 14px',
          borderRadius: '999px',
          background: 'rgba(255, 198, 109, 0.14)',
          border: '1px solid rgba(255, 198, 109, 0.45)',
          color: 'var(--lx-warn, #FFC66D)',
          flexShrink: '0',
        },
      })
    );
  } else if (language && language !== 'plain') {
    titleChildren.push(
      h('span', {
        text: language,
        check: 'text',
        path: '/source',
        style: {
          fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
          fontSize: '24px',
          lineHeight: '1.1',
          color: 'var(--lx-muted, #98A2B3)',
          flexShrink: '0',
        },
      })
    );
  }

  const titleBar = h('div', {
    class: 'lx-code-titlebar',
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '16px',
      height: `${titleBarH}px`,
      padding: '0 22px',
      background: 'var(--lx-surface, #151B28)',
      borderBottom: '1px solid var(--lx-hairline, rgba(255,255,255,0.08))',
      boxSizing: 'border-box',
    },
  }, ...titleChildren);

  const tokenizedLines = tokenize(expandedLines.join('\n'), language);
  const gutterDigits = Math.max(2, String(startLine + expandedLines.length - 1).length);

  const codeBody = h('div', {
    class: 'lx-code-body',
    style: {
      padding: `${bodyPadY}px 18px`,
      boxSizing: 'border-box',
    },
  });

  const codeLinesWrap = h('div', {
    class: 'lx-code-lines',
    check: 'code',
    path: codePath,
    minFont: 22,
    style: {
      fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
      fontSize: `${fontSize}px`,
      lineHeight: String(lineHeight),
      color: 'var(--lx-text, #E9ECF2)',
      whiteSpace: 'pre',
    },
  });

  const lineRows = expandedLines.map((lineText, idx) => {
    const lineNum = startLine + idx;
    const tokens = tokenizedLines[idx] || [];
    const spans = tokensToSpans(tokens, h);

    const accentBar = h('span', {
      class: 'lx-code-focus-bar',
      style: {
        position: 'absolute',
        left: '0',
        top: '2px',
        bottom: '2px',
        width: '4px',
        borderRadius: '2px',
        background: 'var(--lx-accent, #7CC4FF)',
        opacity: '0',
      },
    });

    const lineNumEl = h('span', {
      text: String(lineNum),
      style: {
        display: 'inline-block',
        width: `calc(${gutterDigits}ch + 0.7em)`,
        paddingRight: '0.7em',
        textAlign: 'right',
        color: 'var(--lx-muted, #98A2B3)',
        userSelect: 'none',
        flexShrink: '0',
        boxSizing: 'border-box',
      },
    });

    const codeContentEl = h('span', {
      style: {
        display: 'inline-block',
        whiteSpace: 'pre',
      },
    }, ...(lineText.length > 0 ? spans : [h('span', { text: ' ' })]));

    const row = h('div', {
      class: 'lx-code-line',
      style: {
        position: 'relative',
        display: 'flex',
        alignItems: 'baseline',
        paddingLeft: '10px',
        paddingRight: '8px',
        borderRadius: '6px',
        backgroundColor: 'rgba(124, 196, 255, 0)',
        opacity: '1',
      },
    }, accentBar, lineNumEl, codeContentEl);

    return { lineNum, row, accentBar };
  });

  for (const item of lineRows) {
    codeLinesWrap.appendChild(item.row);
  }
  codeBody.appendChild(codeLinesWrap);
  codeWindow.appendChild(titleBar);
  codeWindow.appendChild(codeBody);
  rootWrap.appendChild(codeWindow);

  // Enter animation for the code window.
  tl.enter(codeWindow, { at: 0, duration: 520, y: 20 });

  // Animate per-line focus across beats.
  for (const item of lineRows) {
    let prevFocused = beats.length > 0 ? isLineFocused(beats[0].focus, item.lineNum) : true;
    tl.set(item.row, {
      opacity: prevFocused ? 1 : 0.35,
      backgroundColor: prevFocused ? 'rgba(124, 196, 255, 0.12)' : 'rgba(124, 196, 255, 0)',
    }, { at: 0 });
    tl.set(item.accentBar, { opacity: prevFocused ? 1 : 0 }, { at: 0 });

    for (let b = 1; b < beats.length; b++) {
      const nextFocused = isLineFocused(beats[b].focus, item.lineNum);
      if (nextFocused !== prevFocused) {
        const at = beatTimes[b]?.startMs ?? 0;
        tl.to(item.row, {
          opacity: nextFocused ? 1 : 0.35,
          backgroundColor: nextFocused ? 'rgba(124, 196, 255, 0.12)' : 'rgba(124, 196, 255, 0)',
        }, { at, duration: 300, ease: 'out' });
        tl.to(item.accentBar, {
          opacity: nextFocused ? 1 : 0,
        }, { at, duration: 300, ease: 'out' });
        prevFocused = nextFocused;
      }
    }
  }

  // Render beat note callouts and leader lines to the right of focused lines.
  if (hasNotes) {
    const leaderSvg = h('svg', {
      ns: 'svg',
      attrs: {
        viewBox: `0 0 ${noteGap} ${safeHeight}`,
        width: String(noteGap),
        height: String(safeHeight),
      },
      style: {
        position: 'absolute',
        left: `${codeWindowWidth}px`,
        top: '0px',
        width: `${noteGap}px`,
        height: `${safeHeight}px`,
        pointerEvents: 'none',
        overflow: 'visible',
      },
    });
    rootWrap.appendChild(leaderSvg);

    for (let b = 0; b < beats.length; b++) {
      const beat = beats[b];
      if (!beat.note || !beat.note.trim()) continue;

      let focusStart = startLine;
      let focusEnd = startLine + expandedLines.length - 1;
      if (Array.isArray(beat.focus) && beat.focus.length === 2) {
        focusStart = beat.focus[0];
        focusEnd = beat.focus[1];
      }
      const midLineIdx = ((focusStart + focusEnd) / 2) - startLine;
      const focusY = windowTop + titleBarH + bodyPadY + (midLineIdx + 0.5) * linePxH;
      const estNoteH = 210;
      const noteTop = Math.max(0, Math.min(safeHeight - estNoteH, Math.round(focusY - estNoteH / 2)));
      const noteMidY = noteTop + Math.round(estNoteH * 0.4);

      const noteTextEl = h('div', {
        check: 'text',
        path: `/beats/${b}/note`,
        text: h.richText ? undefined : beat.note,
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: '24px',
          lineHeight: '1.35',
          color: 'var(--lx-text, #E9ECF2)',
          overflowWrap: 'break-word',
        },
      });
      if (h.richText) {
        noteTextEl.appendChild(h.richText(beat.note));
      }

      const noteCard = h('div', {
        class: 'lx-code-note lx-surface-raised',
        check: 'box',
        path: `/beats/${b}/note`,
        style: {
          position: 'absolute',
          left: `${codeWindowWidth + noteGap}px`,
          top: `${noteTop}px`,
          width: `${noteWidth}px`,
          padding: '16px 18px',
          boxSizing: 'border-box',
          borderRadius: '12px',
          background: 'var(--lx-surface-raised, #1C2433)',
          border: '1px solid var(--lx-accent-border, rgba(124, 196, 255, 0.45))',
          borderLeft: '4px solid var(--lx-accent, #7CC4FF)',
          willChange: 'opacity, transform',
          opacity: '0',
        },
      }, noteTextEl);

      // Leader path connecting code right edge to note left edge.
      const clampedFocusY = Math.max(windowTop + titleBarH + 8, Math.min(windowTop + totalWindowH - 8, focusY));
      const leaderPath = h('path', {
        ns: 'svg',
        attrs: {
          d: `M 0 ${clampedFocusY} C ${noteGap * 0.5} ${clampedFocusY}, ${noteGap * 0.5} ${noteMidY}, ${noteGap} ${noteMidY}`,
          fill: 'none',
          stroke: '#7CC4FF',
          'stroke-width': '2',
        },
        style: { opacity: '0' },
      });
      const leaderDot = h('circle', {
        ns: 'svg',
        attrs: {
          cx: '0',
          cy: String(clampedFocusY),
          r: '4',
          fill: '#7CC4FF',
        },
        style: { opacity: '0' },
      });

      leaderSvg.appendChild(leaderPath);
      leaderSvg.appendChild(leaderDot);
      rootWrap.appendChild(noteCard);

      const startAt = b === 0 ? 0 : (beatTimes[b]?.startMs ?? 0);
      const endAt = b < beats.length - 1 ? (beatTimes[b + 1]?.startMs ?? timing?.durationMs ?? 0) : null;

      tl.set(noteCard, { opacity: 0, transform: 'translateX(12px)' }, { at: 0 });
      tl.set(leaderPath, { opacity: 0 }, { at: 0 });
      tl.set(leaderDot, { opacity: 0 }, { at: 0 });

      tl.to(noteCard, { opacity: 1, transform: 'translateX(0px)' }, { at: startAt, duration: 320, ease: 'out' });
      tl.to(leaderPath, { opacity: 0.85 }, { at: startAt, duration: 320, ease: 'out' });
      tl.to(leaderDot, { opacity: 1 }, { at: startAt, duration: 320, ease: 'out' });

      if (endAt !== null) {
        tl.to(noteCard, { opacity: 0, transform: 'translateX(8px)' }, { at: Math.max(startAt, endAt - 180), duration: 180, ease: 'out' });
        tl.to(leaderPath, { opacity: 0 }, { at: Math.max(startAt, endAt - 180), duration: 180, ease: 'out' });
        tl.to(leaderDot, { opacity: 0 }, { at: Math.max(startAt, endAt - 180), duration: 180, ease: 'out' });
      }
    }
  }

  el.appendChild(rootWrap);
}

registerScene('code', { build });
export { build };
