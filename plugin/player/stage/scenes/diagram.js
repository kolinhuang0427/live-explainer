import { registerScene } from '../runtime.js';
import { layoutGraph } from '../lib/graph-layout.js';

const KIND_COLORS = {
  module: 'var(--lx-kind-module, #7CC4FF)',
  service: 'var(--lx-kind-service, #B79CFF)',
  store: 'var(--lx-kind-store, #7EE0B5)',
  external: 'var(--lx-kind-external, #FFC66D)',
  actor: 'var(--lx-kind-actor, #FF9E8A)',
  file: 'var(--lx-kind-file, #98A2B3)',
};

function buildSmoothEdgePath(points, direction) {
  if (!points || points.length === 0) return '';
  if (points.length === 2) {
    const [p0, p1] = points;
    if (direction === 'tb') {
      const dy = Math.max(24, Math.abs(p1.y - p0.y) * 0.45);
      return `M ${p0.x} ${p0.y} C ${p0.x} ${p0.y + dy}, ${p1.x} ${p1.y - dy}, ${p1.x} ${p1.y}`;
    }
    const dx = Math.max(30, Math.abs(p1.x - p0.x) * 0.45);
    return `M ${p0.x} ${p0.y} C ${p0.x + dx} ${p0.y}, ${p1.x - dx} ${p1.y}, ${p1.x} ${p1.y}`;
  }

  // Multi-point polyline with rounded corners.
  const radius = 14;
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 1 || len2 < 1) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }
    const r = Math.min(radius, len1 * 0.45, len2 * 0.45);
    const ax = curr.x - (v1x / len1) * r;
    const ay = curr.y - (v1y / len1) * r;
    const bx = curr.x + (v2x / len2) * r;
    const by = curr.y + (v2y / len2) * r;
    d += ` L ${ax.toFixed(2)} ${ay.toFixed(2)} Q ${curr.x} ${curr.y} ${bx.toFixed(2)} ${by.toFixed(2)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}

function polylineLength(points) {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return Math.max(40, Math.round(len * 1.12));
}

function pointAlongPolyline(points, t) {
  if (!points || points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0];
  let total = 0;
  const segLens = [];
  for (let i = 1; i < points.length; i++) {
    const l = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    segLens.push(l);
    total += l;
  }
  if (total === 0) return points[0];
  let target = total * t;
  for (let i = 0; i < segLens.length; i++) {
    if (target <= segLens[i] || i === segLens.length - 1) {
      const frac = segLens[i] === 0 ? 0 : target / segLens[i];
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * frac,
        y: points[i].y + (points[i + 1].y - points[i].y) * frac,
      };
    }
    target -= segLens[i];
  }
  return points[points.length - 1];
}

function rectsOverlap(a, b, pad = 6) {
  return (
    a.x - pad < b.x + b.w &&
    a.x + a.w + pad > b.x &&
    a.y - pad < b.y + b.h &&
    a.y + a.h + pad > b.y
  );
}

function build({ el, spec, timing, tl, h, safeWidth = 1680, safeHeight = 814 }) {
  const nodes = Array.isArray(spec.nodes) ? spec.nodes : [];
  const edges = Array.isArray(spec.edges) ? spec.edges : [];
  const direction = spec.direction === 'tb' ? 'tb' : 'lr';
  const beats = Array.isArray(spec.beats) ? spec.beats : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];

  const hasHeading = typeof spec.heading === 'string' && spec.heading.trim().length > 0;
  const headingBandH = hasHeading ? 80 : 0;
  const canvasW = safeWidth;
  const canvasH = safeHeight - headingBandH;

  const wrap = h('div', {
    class: 'lx-diagram-stage',
    style: {
      position: 'relative',
      width: `${safeWidth}px`,
      height: `${safeHeight}px`,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
    },
  });
  el.appendChild(wrap);

  if (hasHeading) {
    const headingEl = h('div', {
      class: 'lx-scene-heading',
      text: h.richText ? undefined : spec.heading,
      check: 'text',
      path: '/heading',
      style: {
        margin: '0 0 16px 0',
        fontFamily: 'var(--lx-font-sans, sans-serif)',
        fontSize: '48px',
        fontWeight: '600',
        lineHeight: '1.15',
        letterSpacing: '-0.015em',
        color: 'var(--lx-text, #E9ECF2)',
        height: '64px',
        flexShrink: '0',
      },
    });
    if (h.richText) headingEl.appendChild(h.richText(spec.heading));
    wrap.appendChild(headingEl);
    tl.enter(headingEl, { at: 0, duration: 480, y: 16 });
  }

  const canvas = h('div', {
    class: 'lx-diagram-canvas',
    style: {
      position: 'relative',
      width: `${canvasW}px`,
      height: `${canvasH}px`,
      flexShrink: '0',
    },
  });
  wrap.appendChild(canvas);

  const laidOut = layoutGraph({
    nodes,
    edges,
    direction,
    width: canvasW,
    height: canvasH,
  });

  const nodeBoxById = new Map(laidOut.nodes.map((n) => [n.id, n]));
  const nodeIndexById = new Map(nodes.map((n, i) => [n.id, i]));

  // Map each node id to its reveal beat index.
  const revealBeatOf = new Map();
  beats.forEach((beat, bIdx) => {
    for (const id of beat.reveal || []) {
      if (!revealBeatOf.has(id)) {
        revealBeatOf.set(id, bIdx);
      }
    }
  });
  for (const n of nodes) {
    if (!revealBeatOf.has(n.id)) revealBeatOf.set(n.id, 0);
  }

  // SVG layer for edges + arrowheads.
  const markerId = 'lx-diag-arrow';
  const markerFocusId = 'lx-diag-arrow-focus';
  const svgEl = h('svg', {
    ns: 'svg',
    attrs: {
      viewBox: `0 0 ${canvasW} ${canvasH}`,
      width: String(canvasW),
      height: String(canvasH),
    },
    style: {
      position: 'absolute',
      left: '0px',
      top: '0px',
      width: `${canvasW}px`,
      height: `${canvasH}px`,
      overflow: 'visible',
      pointerEvents: 'none',
    },
  });

  const defs = h('defs', { ns: 'svg' },
    h('marker', {
      ns: 'svg',
      attrs: {
        id: markerId,
        viewBox: '0 0 10 10',
        refX: '9',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto-start-reverse',
      },
    },
      h('path', {
        ns: 'svg',
        attrs: {
          d: 'M 0 1.5 L 9 5 L 0 8.5 z',
          fill: '#98A2B3',
        },
      })
    ),
    h('marker', {
      ns: 'svg',
      attrs: {
        id: markerFocusId,
        viewBox: '0 0 10 10',
        refX: '9',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto-start-reverse',
      },
    },
      h('path', {
        ns: 'svg',
        attrs: {
          d: 'M 0 1.5 L 9 5 L 0 8.5 z',
          fill: '#7CC4FF',
        },
      })
    )
  );
  svgEl.appendChild(defs);
  canvas.appendChild(svgEl);

  // Render node cards.
  const nodeItems = laidOut.nodes.map((box) => {
    const specNode = nodes[nodeIndexById.get(box.id)];
    const nodeIdx = nodeIndexById.get(box.id);
    const kind = specNode?.kind || 'module';
    const accentColor = KIND_COLORS[kind] || KIND_COLORS.module;
    const hasSub = typeof specNode?.sublabel === 'string' && specNode.sublabel.trim().length > 0;
    const labelLen = String(specNode?.label || '').length;
    const compactV = box.h < 95 || box.w < 190;
    const labelSize =
      box.w >= 320 && box.h >= 150 && labelLen <= 24
        ? 30
        : box.w >= 240 && box.h >= 120 && labelLen <= 22
          ? 27
          : 24;
    const subSize = box.w >= 320 && box.h >= 150 ? 25 : 24;

    const cardChildren = [
      h('div', {
        style: {
          position: 'absolute',
          left: '0',
          top: '0',
          right: '0',
          height: '4px',
          background: accentColor,
        },
      }),
      h('div', {
        text: specNode?.label || box.id,
        check: 'text',
        path: `/nodes/${nodeIdx}/label`,
        style: {
          fontFamily: 'var(--lx-font-sans, sans-serif)',
          fontSize: `${labelSize}px`,
          fontWeight: '600',
          lineHeight: compactV ? '1.08' : '1.14',
          color: 'var(--lx-text, #E9ECF2)',
          textAlign: 'center',
          overflowWrap: 'break-word',
          maxWidth: '100%',
        },
      }),
    ];

    if (hasSub) {
      cardChildren.push(
        h('div', {
          class: 'lx-diagram-sublabel',
          text: specNode.sublabel,
          check: 'text',
          path: `/nodes/${nodeIdx}/sublabel`,
          style: {
            fontFamily: 'var(--lx-font-sans, sans-serif)',
            fontSize: `${subSize}px`,
            lineHeight: compactV ? '1.08' : '1.14',
            color: 'var(--lx-muted, #98A2B3)',
            textAlign: 'center',
            overflowWrap: 'break-word',
            maxWidth: '100%',
          },
        })
      );
    }

    const card = h('div', {
      class: 'lx-diagram-node lx-surface-raised',
      check: 'box',
      path: `/nodes/${nodeIdx}`,
      style: {
        position: 'absolute',
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.w}px`,
        height: `${box.h}px`,
        padding: compactV ? '4px 9px' : '10px 14px',
        boxSizing: 'border-box',
        borderRadius: '14px',
        background: 'var(--lx-surface-raised, #1C2433)',
        border: '1.5px solid var(--lx-hairline, rgba(255,255,255,0.12))',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: compactV ? '2px' : '4px',
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
        willChange: 'opacity, transform',
        opacity: '0',
      },
    }, ...cardChildren);

    canvas.appendChild(card);

    const revBeat = revealBeatOf.get(box.id) ?? 0;
    const revAt = revBeat === 0 ? 0 : (beatTimes[revBeat]?.startMs ?? 0);
    const revFocus = beats[revBeat]?.focus;
    const revFocused = !Array.isArray(revFocus) || revFocus.length === 0 || revFocus.includes(box.id);
    const revOpacity = revFocused ? 1 : 0.5;

    tl.set(card, {
      opacity: 0,
      transform: 'translateY(14px)',
      borderColor: Array.isArray(revFocus) && revFocus.length > 0 && revFocused ? '#7CC4FF' : 'rgba(255,255,255,0.12)',
    }, { at: 0 });
    tl.to(card, {
      opacity: [0, revOpacity],
      transform: ['translateY(14px)', 'translateY(0px)'],
    }, { at: revAt, duration: 420, ease: 'out' });

    return { id: box.id, card, revBeat, revAt, revFocused, accentColor };
  });

  // Render edges and label chips.
  const placedChips = [];
  const edgeItems = laidOut.edges.map((layoutEdge, eIdx) => {
    const specEdge = edges[eIdx] || layoutEdge;
    const d = buildSmoothEdgePath(layoutEdge.points, direction);
    const approxLen = polylineLength(layoutEdge.points);

    const pathEl = h('path', {
      ns: 'svg',
      attrs: {
        d,
        fill: 'none',
        stroke: '#98A2B3',
        'stroke-width': '2.5',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'marker-end': `url(#${markerId})`,
      },
      style: {
        opacity: '0',
      },
    });
    svgEl.appendChild(pathEl);

    const fromRev = revealBeatOf.get(layoutEdge.from) ?? 0;
    const toRev = revealBeatOf.get(layoutEdge.to) ?? 0;
    const edgeRevBeat = Math.max(fromRev, toRev);
    const edgeStartAt = (edgeRevBeat === 0 ? 0 : (beatTimes[edgeRevBeat]?.startMs ?? 0)) + 120;

    // Determine exact path length when supported, with polyline fallback.
    const measuredLen = typeof pathEl.getTotalLength === 'function' ? pathEl.getTotalLength() : 0;
    const strokeLen = Math.max(approxLen, Math.ceil(measuredLen || 0));

    tl.set(pathEl, {
      opacity: 0,
      strokeDasharray: String(strokeLen),
      strokeDashoffset: String(strokeLen),
    }, { at: 0 });
    tl.drawStroke(pathEl, strokeLen, { at: edgeStartAt, duration: 420, ease: 'out' });

    let chipEl = null;
    if (specEdge.label && String(specEdge.label).trim().length > 0) {
      const labelStr = String(specEdge.label);
      chipEl = h('div', {
        class: 'lx-diagram-edge-chip',
        check: 'box',
        path: `/edges/${eIdx}/label`,
        style: {
          position: 'absolute',
          left: '0px',
          top: '0px',
          padding: '3px 10px',
          borderRadius: '999px',
          background: 'var(--lx-surface, #151B28)',
          border: '1px solid var(--lx-hairline-strong, rgba(255,255,255,0.16))',
          opacity: '0',
          pointerEvents: 'none',
          whiteSpace: 'nowrap',
        },
      },
        h('span', {
          text: labelStr,
          check: 'text',
          path: `/edges/${eIdx}/label`,
          style: {
            fontFamily: 'var(--lx-font-sans, sans-serif)',
            fontSize: '24px',
            lineHeight: '1.1',
            color: '#CBD5E1',
            whiteSpace: 'nowrap',
          },
        })
      );
      canvas.appendChild(chipEl);

      // Measure actual chip dimensions in mounted DOM (falling back cleanly if detached).
      const estW = Math.ceil(chipEl.offsetWidth || Math.max(72, Math.round(labelStr.length * 14.5 + 26)));
      const estH = Math.ceil(chipEl.offsetHeight || 36);
      const sideStep = Math.round((laidOut.nodes[0]?.w || 220) / 2 + estW / 2 + 12);

      // Phase 1: tight placement directly on or within <= 24px of the edge's own path.
      const tightT = [0.5, 0.44, 0.56, 0.36, 0.64];
      const tightOffsets = [
        [0, 0], [0, -18], [0, 18], [0, -24], [0, 24],
        [-18, 0], [18, 0], [-24, 0], [24, 0],
      ];
      // Phase 2: close local neighborhood offsets when tight spots are blocked (e.g. crowded 12-edge graphs).
      const localT = [0.5, 0.35, 0.65, 0.24, 0.76, 0.14, 0.86];
      const localOffsets =
        direction === 'tb'
          ? [
              [-48, 0], [48, 0], [-96, 0], [96, 0],
              [-sideStep, 0], [sideStep, 0],
              [-sideStep, -24], [sideStep, -24], [-sideStep, 24], [sideStep, 24],
              [0, -44], [0, 44],
            ]
          : [
              [0, -44], [0, 44], [0, -72], [0, 72],
              [0, -100], [0, 100], [0, -128], [0, 128],
              [-48, -96], [48, -96], [-48, 96], [48, 96],
              [-110, -128], [110, -128], [-110, 128], [110, 128],
            ];

      const isFreeRect = (rect) =>
        !laidOut.nodes.some((nb) => rectsOverlap(rect, nb, 5)) &&
        !placedChips.some((cb) => rectsOverlap(rect, cb, 6));

      let bestRect = null;
      tightLoop: for (const [dx, dy] of tightOffsets) {
        for (const t of tightT) {
          const pt = pointAlongPolyline(layoutEdge.points, t);
          const rx = Math.max(4, Math.min(canvasW - estW - 4, Math.round(pt.x - estW / 2 + dx)));
          const ry = Math.max(4, Math.min(canvasH - estH - 4, Math.round(pt.y - estH / 2 + dy)));
          const rect = { x: rx, y: ry, w: estW, h: estH };
          if (isFreeRect(rect)) {
            bestRect = rect;
            break tightLoop;
          }
        }
      }

      if (!bestRect) {
        localLoop: for (const [dx, dy] of localOffsets) {
          for (const t of localT) {
            const pt = pointAlongPolyline(layoutEdge.points, t);
            const rx = Math.max(4, Math.min(canvasW - estW - 4, Math.round(pt.x - estW / 2 + dx)));
            const ry = Math.max(4, Math.min(canvasH - estH - 4, Math.round(pt.y - estH / 2 + dy)));
            const rect = { x: rx, y: ry, w: estW, h: estH };
            if (isFreeRect(rect)) {
              bestRect = rect;
              break localLoop;
            }
          }
        }
      }

      // Fallback: full-canvas 2D free-slot scan sorted by distance to the edge midpoint.
      if (!bestRect) {
        const midPt = pointAlongPolyline(layoutEdge.points, 0.5);
        const freeSlots = [];
        const maxRx = Math.max(4, canvasW - estW - 4);
        const maxRy = Math.max(4, canvasH - estH - 4);
        for (let ry = 4; ry <= maxRy; ry += 18) {
          for (let rx = 4; rx <= maxRx; rx += 24) {
            const rect = { x: rx, y: ry, w: estW, h: estH };
            if (isFreeRect(rect)) {
              const cx = rx + estW / 2;
              const cy = ry + estH / 2;
              const dist = Math.hypot(cx - midPt.x, cy - midPt.y);
              freeSlots.push({ rect, dist });
            }
          }
        }
        if (freeSlots.length > 0) {
          freeSlots.sort((a, b) => a.dist - b.dist);
          bestRect = freeSlots[0].rect;
        } else {
          const pt = midPt;
          bestRect = {
            x: Math.max(4, Math.min(maxRx, Math.round(pt.x - estW / 2))),
            y: Math.max(4, Math.min(maxRy, Math.round(pt.y - estH / 2))),
            w: estW,
            h: estH,
          };
        }
      }

      placedChips.push(bestRect);
      chipEl.style.left = `${bestRect.x}px`;
      chipEl.style.top = `${bestRect.y}px`;

      tl.set(chipEl, { opacity: 0 }, { at: 0 });
      tl.to(chipEl, { opacity: 1 }, { at: edgeStartAt + 160, duration: 280, ease: 'out' });
    }

    return {
      from: layoutEdge.from,
      to: layoutEdge.to,
      pathEl,
      chipEl,
      edgeRevBeat,
      edgeStartAt,
    };
  });

  // Apply beat-by-beat focus highlights (after nodes/edges have been revealed).
  const hasAnyFocus = beats.some((b) => Array.isArray(b.focus) && b.focus.length > 0);
  if (hasAnyFocus) {
    for (const item of nodeItems) {
      let prevDimmed = !item.revFocused;
      for (let b = item.revBeat + 1; b < beats.length; b++) {
        const beat = beats[b];
        const focusArr = Array.isArray(beat.focus) && beat.focus.length > 0 ? beat.focus : null;
        const isFocused = focusArr ? focusArr.includes(item.id) : true;
        const shouldDim = !isFocused;
        const at = beatTimes[b]?.startMs ?? 0;

        if (shouldDim !== prevDimmed) {
          tl.to(item.card, {
            opacity: shouldDim ? 0.5 : 1,
            borderColor: shouldDim ? 'rgba(255,255,255,0.12)' : '#7CC4FF',
          }, { at, duration: 300, ease: 'out' });
          prevDimmed = shouldDim;
        } else if (focusArr && isFocused) {
          tl.to(item.card, {
            borderColor: '#7CC4FF',
          }, { at, duration: 300, ease: 'out' });
        }
      }
    }

    for (const edge of edgeItems) {
      let prevDimmed = false;
      for (let b = edge.edgeRevBeat; b < beats.length; b++) {
        const beat = beats[b];
        const focusArr = Array.isArray(beat.focus) && beat.focus.length > 0 ? beat.focus : null;
        const isFocused = focusArr
          ? focusArr.includes(edge.from) || focusArr.includes(edge.to)
          : true;
        const shouldDim = !isFocused;
        const at = b === edge.edgeRevBeat ? edge.edgeStartAt + 430 : (beatTimes[b]?.startMs ?? 0);

        if (b === edge.edgeRevBeat && shouldDim) {
          tl.to(edge.pathEl, { opacity: 0.42 }, { at, duration: 240, ease: 'out' });
          // Dim the label text, not the chip: a translucent chip lets its own edge show through as a strike-through.
          if (edge.chipEl?.firstElementChild) tl.to(edge.chipEl.firstElementChild, { opacity: 0.5 }, { at, duration: 240, ease: 'out' });
          prevDimmed = true;
        } else if (b > edge.edgeRevBeat && shouldDim !== prevDimmed) {
          tl.to(edge.pathEl, {
            opacity: shouldDim ? 0.42 : 1,
            stroke: shouldDim ? '#98A2B3' : '#7CC4FF',
          }, { at, duration: 300, ease: 'out' });
          if (edge.chipEl?.firstElementChild) {
            tl.to(edge.chipEl.firstElementChild, { opacity: shouldDim ? 0.5 : 1 }, { at, duration: 300, ease: 'out' });
          }
          prevDimmed = shouldDim;
        }
      }
    }
  }

  // Silence unused nodeBoxById lint if needed
  void nodeBoxById;
}

registerScene('diagram', { build });
export { build };
