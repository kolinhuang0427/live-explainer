import { registerScene } from '../runtime.js';

function buildTreeRows(entries, beats = []) {
  // Collect all explicit focus paths (normalized without trailing slash) so we never compact a directly-focused folder.
  const explicitFocusPaths = new Set();
  for (const b of beats) {
    if (Array.isArray(b.focus)) {
      for (const fp of b.focus) {
        explicitFocusPaths.add(String(fp || '').replace(/\/+$/, ''));
      }
    }
  }

  // Build a deterministic hierarchy preserving entry order while grouping shared folders.
  const root = { name: '', path: '', depth: -1, isDir: true, children: [], childMap: new Map(), entryIndex: -1, note: '' };

  entries.forEach((entry, idx) => {
    const clean = String(entry.path || '').replace(/\/+$/, '');
    const parts = clean.split('/').filter(Boolean);
    let cur = root;
    let accum = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      accum = accum ? `${accum}/${part}` : part;
      const isLast = i === parts.length - 1;
      let node = cur.childMap.get(part);
      if (!node) {
        node = {
          name: part,
          path: accum,
          depth: i,
          isDir: !isLast,
          children: [],
          childMap: new Map(),
          entryIndex: -1,
          note: '',
        };
        cur.childMap.set(part, node);
        cur.children.push(node);
      } else if (!isLast) {
        node.isDir = true;
      }
      if (isLast) {
        node.entryIndex = idx;
        node.note = entry.note || '';
        // If another entry lives inside this path, it will flip to isDir = true;
        // otherwise infer directory from grounding metadata (entry.isDir) or trailing slash.
        if (entry.isDir === true || String(entry.path || '').endsWith('/')) {
          node.isDir = true;
        }
      }
      cur = node;
    }
  });

  // Compact chains of synthesized single-child directories (e.g., core/cli/) unless referenced by an entry or focus.
  function compact(node, depth) {
    node.depth = depth;
    for (let i = 0; i < node.children.length; i++) {
      let child = node.children[i];
      while (
        child.entryIndex === -1 &&
        !explicitFocusPaths.has(child.path) &&
        child.children.length === 1 &&
        (child.children[0].isDir || child.children[0].children.length > 0)
      ) {
        const grand = child.children[0];
        grand.name = `${child.name}/${grand.name}`;
        child = grand;
      }
      node.children[i] = child;
      compact(child, depth + 1);
    }
  }
  compact(root, -1);

  // Sort directories before files within each folder while keeping input order within each group.
  const rows = [];
  function walk(node) {
    const sorted = [...node.children].sort((a, b) => {
      const aDir = a.isDir || a.children.length > 0 ? 1 : 0;
      const bDir = b.isDir || b.children.length > 0 ? 1 : 0;
      return bDir - aDir;
    });
    for (const child of sorted) {
      rows.push({
        name: child.name,
        path: child.path,
        depth: child.depth,
        isDir: child.isDir || child.children.length > 0,
        entryIndex: child.entryIndex,
        note: child.note,
      });
      walk(child);
    }
  }
  walk(root);
  return rows;
}

function makeFolderGlyph(h) {
  return h('span', {
    class: 'lx-ft-glyph-folder',
    style: {
      position: 'relative',
      display: 'inline-block',
      width: '20px',
      height: '15px',
      marginTop: '3px',
      borderRadius: '3px',
      background: 'rgba(124, 196, 255, 0.25)',
      border: '1.5px solid var(--lx-accent, #7CC4FF)',
      boxSizing: 'border-box',
      flexShrink: '0',
    },
  },
    h('span', {
      style: {
        position: 'absolute',
        left: '-1.5px',
        top: '-5px',
        width: '9px',
        height: '4px',
        borderRadius: '2px 2px 0 0',
        background: 'var(--lx-accent, #7CC4FF)',
      },
    })
  );
}

function makeFileGlyph(h) {
  return h('span', {
    class: 'lx-ft-glyph-file',
    style: {
      position: 'relative',
      display: 'inline-block',
      width: '16px',
      height: '20px',
      borderRadius: '3px',
      background: 'rgba(233, 236, 242, 0.06)',
      border: '1.5px solid var(--lx-muted, #98A2B3)',
      boxSizing: 'border-box',
      flexShrink: '0',
    },
  },
    h('span', {
      style: {
        position: 'absolute',
        top: '5px',
        left: '3px',
        right: '3px',
        height: '1.5px',
        background: 'var(--lx-muted, #98A2B3)',
        opacity: '0.7',
      },
    }),
    h('span', {
      style: {
        position: 'absolute',
        top: '10px',
        left: '3px',
        right: '5px',
        height: '1.5px',
        background: 'var(--lx-muted, #98A2B3)',
        opacity: '0.5',
      },
    })
  );
}

function isRowFocused(focus, rowPath, allDescendantPaths) {
  if (focus === 'all') return 'direct';
  if (!Array.isArray(focus)) return 'none';
  const normRow = String(rowPath || '').replace(/\/+$/, '');
  const normFocus = focus.map((fp) => String(fp || '').replace(/\/+$/, ''));
  if (normFocus.includes(normRow)) return 'direct';
  for (const fp of normFocus) {
    if (fp.startsWith(`${normRow}/`) || allDescendantPaths.has(fp)) {
      return 'ancestor';
    }
  }
  return 'none';
}

function build({ el, spec, timing, tl, h, safeWidth = 1680, safeHeight = 814 }) {
  const entries = Array.isArray(spec.entries) ? spec.entries : [];
  const beats = Array.isArray(spec.beats) ? spec.beats : [];
  const rows = buildTreeRows(entries, beats);
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];

  const wrap = h('div', {
    class: 'lx-filetree-stage',
    style: {
      width: `${safeWidth}px`,
      height: `${safeHeight}px`,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
      gap: '16px',
    },
  });

  const treeLabel = spec.label || 'Repository structure';
  const labelEl = h('div', {
    class: 'lx-scene-heading',
    text: h.richText ? undefined : treeLabel,
    check: 'text',
    path: '/label',
    style: {
      margin: '0',
      fontFamily: 'var(--lx-font-sans, sans-serif)',
      fontSize: '42px',
      fontWeight: '600',
      lineHeight: '1.15',
      letterSpacing: '-0.015em',
      color: 'var(--lx-text, #E9ECF2)',
      flexShrink: '0',
    },
  });
  if (h.richText) labelEl.appendChild(h.richText(treeLabel));
  wrap.appendChild(labelEl);
  tl.enter(labelEl, { at: 0, duration: 480, y: 16 });

  const rowCount = Math.max(1, rows.length);
  const availCardH = safeHeight - (rowCount > 14 ? 62 : 68);
  const padY = rowCount > 14 ? 6 : 20;
  const maxRowH = Math.floor((availCardH - 8 - padY * 2) / rowCount);
  const rowHeight = Math.max(25, Math.min(54, maxRowH));
  const fontSize = rowCount <= 10 ? 28 : rowCount <= 14 ? 26 : 24;
  const rowLineHeight = rowHeight < 32 ? '1.04' : '1.2';

  if (rowCount > 14) {
    labelEl.style.fontSize = '38px';
  }

  const panel = h('div', {
    class: 'lx-filetree-panel lx-surface',
    check: 'box',
    path: '/entries',
    style: {
      width: `${safeWidth}px`,
      maxHeight: `${availCardH}px`,
      padding: `${padY}px 28px`,
      boxSizing: 'border-box',
      background: 'var(--lx-surface, #151B28)',
      border: '1px solid var(--lx-hairline, rgba(255,255,255,0.08))',
      borderRadius: '16px',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'flex-start',
      overflow: 'hidden',
    },
  });

  const rowEls = rows.map((row) => {
    const accentBar = h('span', {
      style: {
        position: 'absolute',
        left: '0',
        top: '4px',
        bottom: '4px',
        width: '4px',
        borderRadius: '2px',
        background: 'var(--lx-accent, #7CC4FF)',
        opacity: '0',
      },
    });

    const indentChildren = [];
    for (let d = 0; d < row.depth; d++) {
      indentChildren.push(
        h('span', {
          style: {
            display: 'inline-block',
            width: '28px',
            height: `${rowHeight}px`,
            borderLeft: '1.5px solid var(--lx-hairline, rgba(255,255,255,0.08))',
            marginLeft: '8px',
            flexShrink: '0',
          },
        })
      );
    }

    const glyph = row.isDir ? makeFolderGlyph(h) : makeFileGlyph(h);
    const nameEl = h('span', {
      text: row.isDir ? `${row.name}/` : row.name,
      check: row.entryIndex >= 0 ? 'text' : undefined,
      path: row.entryIndex >= 0 ? `/entries/${row.entryIndex}/path` : undefined,
      style: {
        fontFamily: 'var(--lx-font-mono, ui-monospace, Menlo, Consolas, monospace)',
        fontSize: `${fontSize}px`,
        lineHeight: rowLineHeight,
        color: row.isDir ? 'var(--lx-text, #E9ECF2)' : 'var(--lx-text, #E9ECF2)',
        fontWeight: row.isDir ? '600' : '400',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        minWidth: '0',
      },
    });

    const leftPart = h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        minWidth: '0',
        flex: '1',
      },
    }, ...indentChildren, glyph, nameEl);

    const rowChildren = [accentBar, leftPart];

    if (row.note) {
      const noteEl = h('span', {
        text: h.richText ? undefined : row.note,
        check: 'text',
        path: `/entries/${row.entryIndex}/note`,
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: `${Math.max(24, fontSize - 2)}px`,
          lineHeight: rowLineHeight,
          color: 'var(--lx-muted, #98A2B3)',
          whiteSpace: 'nowrap',
          marginLeft: '24px',
          flexShrink: '0',
        },
      });
      if (h.richText) noteEl.appendChild(h.richText(row.note));
      rowChildren.push(noteEl);
    }

    const rowEl = h('div', {
      class: 'lx-filetree-row',
      style: {
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        height: `${rowHeight}px`,
        flexShrink: '0',
        overflow: 'hidden',
        paddingLeft: '14px',
        paddingRight: '14px',
        borderRadius: '8px',
        backgroundColor: 'rgba(124, 196, 255, 0)',
        boxSizing: 'border-box',
      },
    }, ...rowChildren);

    panel.appendChild(rowEl);
    return { row, rowEl, accentBar };
  });

  wrap.appendChild(panel);
  tl.enter(panel, { at: 0, duration: 520, y: 20 });

  // Focus animations across beats.
  const emptySet = new Set();
  for (const item of rowEls) {
    let prevMode = beats.length > 0 ? isRowFocused(beats[0].focus, item.row.path, emptySet) : 'direct';
    const modeOpacity = (m) => (m === 'direct' ? 1 : m === 'ancestor' ? 0.72 : 0.35);
    const modeBg = (m) => (m === 'direct' ? 'rgba(124, 196, 255, 0.11)' : 'rgba(124, 196, 255, 0)');
    const modeBar = (m) => (m === 'direct' ? 1 : 0);

    tl.set(item.rowEl, {
      opacity: modeOpacity(prevMode),
      backgroundColor: modeBg(prevMode),
    }, { at: 0 });
    tl.set(item.accentBar, { opacity: modeBar(prevMode) }, { at: 0 });

    for (let b = 1; b < beats.length; b++) {
      const nextMode = isRowFocused(beats[b].focus, item.row.path, emptySet);
      if (nextMode !== prevMode) {
        const at = beatTimes[b]?.startMs ?? 0;
        tl.to(item.rowEl, {
          opacity: modeOpacity(nextMode),
          backgroundColor: modeBg(nextMode),
        }, { at, duration: 300, ease: 'out' });
        tl.to(item.accentBar, {
          opacity: modeBar(nextMode),
        }, { at, duration: 300, ease: 'out' });
        prevMode = nextMode;
      }
    }
  }

  el.appendChild(wrap);
}

registerScene('filetree', { build });
export { build };
