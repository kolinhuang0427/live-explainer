/**
 * DOM-free layered Sugiyama-style graph layout for diagram scenes.
 * Handles cycles (DFS back-edge reversal), longest-path layering,
 * barycentre node ordering, disconnected components, and obstacle-avoiding
 * edge routing inside `{ width, height }`.
 */

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function findWeakComponents(nodeIds, edges) {
  const adj = new Map(nodeIds.map((id) => [id, new Set()]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const seen = new Set();
  const components = [];
  for (const id of nodeIds) {
    if (seen.has(id)) continue;
    const comp = [];
    const queue = [id];
    seen.add(id);
    while (queue.length > 0) {
      const cur = queue.shift();
      comp.push(cur);
      for (const nxt of adj.get(cur)) {
        if (!seen.has(nxt)) {
          seen.add(nxt);
          queue.push(nxt);
        }
      }
    }
    components.push(comp);
  }
  return components;
}

/**
 * Lay out a single connected component in logical (layer, order) coordinates.
 * Returns { cells: Map<id, { col, row }>, cols, rows }.
 */
function layoutComponent(compIds, edges, indexById) {
  if (compIds.length === 1) {
    return {
      cells: new Map([[compIds[0], { col: 0, row: 0 }]]),
      cols: 1,
      rows: 1,
    };
  }

  const compSet = new Set(compIds);
  const compEdges = edges.filter(
    (e) => e.from !== e.to && compSet.has(e.from) && compSet.has(e.to)
  );

  // 1. Break cycles via DFS back-edge reversal (guaranteed cycle-free).
  const outAdj = new Map(compIds.map((id) => [id, []]));
  for (const e of compEdges) {
    outAdj.get(e.from).push(e.to);
  }
  const dfsState = new Map(); // 0/undefined=unvisited, 1=visiting, 2=done
  const backEdgeKeys = new Set();

  function dfs(u) {
    dfsState.set(u, 1);
    for (const v of outAdj.get(u)) {
      const st = dfsState.get(v) || 0;
      if (st === 1) {
        backEdgeKeys.add(`${u}->${v}`);
      } else if (st === 0) {
        dfs(v);
      }
    }
    dfsState.set(u, 2);
  }

  for (const id of compIds) {
    if ((dfsState.get(id) || 0) === 0) dfs(id);
  }

  // Build DAG edges (reversing back-edges, deduplicated).
  const dagSucc = new Map(compIds.map((id) => [id, []]));
  const dagPred = new Map(compIds.map((id) => [id, []]));
  const seenDag = new Set();

  for (const e of compEdges) {
    const isBack = backEdgeKeys.has(`${e.from}->${e.to}`);
    const u = isBack ? e.to : e.from;
    const v = isBack ? e.from : e.to;
    if (u === v) continue;
    const key = `${u}->${v}`;
    if (seenDag.has(key)) continue;
    seenDag.add(key);
    dagSucc.get(u).push(v);
    dagPred.get(v).push(u);
  }

  // 2. Topological sort (Kahn's algorithm) + longest-path layer assignment.
  const inDeg = new Map(compIds.map((id) => [id, dagPred.get(id).length]));
  const ready = compIds.filter((id) => inDeg.get(id) === 0);
  ready.sort((a, b) => indexById.get(a) - indexById.get(b));
  const topo = [];

  while (ready.length > 0) {
    const u = ready.shift();
    topo.push(u);
    for (const v of dagSucc.get(u)) {
      const d = inDeg.get(v) - 1;
      inDeg.set(v, d);
      if (d === 0) {
        ready.push(v);
        ready.sort((a, b) => indexById.get(a) - indexById.get(b));
      }
    }
  }

  // Fallback if anything remained (should never happen after DFS back-edge reversal).
  if (topo.length < compIds.length) {
    for (const id of compIds) {
      if (!topo.includes(id)) topo.push(id);
    }
  }

  const layerOf = new Map();
  let maxLayer = 0;
  for (const u of topo) {
    let l = 0;
    for (const p of dagPred.get(u)) {
      l = Math.max(l, (layerOf.get(p) ?? 0) + 1);
    }
    layerOf.set(u, l);
    if (l > maxLayer) maxLayer = l;
  }

  // 3. Insert dummy nodes for multi-layer spans to improve barycentre crossing minimization.
  const layers = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of compIds) {
    layers[layerOf.get(id)].push(id);
  }

  const extSucc = new Map(compIds.map((id) => [id, []]));
  const extPred = new Map(compIds.map((id) => [id, []]));
  let dummyCount = 0;
  const isDummy = new Set();

  for (const [u, succs] of dagSucc.entries()) {
    const lu = layerOf.get(u);
    for (const v of succs) {
      const lv = layerOf.get(v);
      if (lv - lu <= 1) {
        extSucc.get(u).push(v);
        extPred.get(v).push(u);
      } else {
        let prev = u;
        for (let l = lu + 1; l < lv; l++) {
          const dId = `__dummy_${dummyCount++}`;
          isDummy.add(dId);
          layers[l].push(dId);
          extSucc.set(dId, []);
          extPred.set(dId, [prev]);
          extSucc.get(prev).push(dId);
          prev = dId;
        }
        extSucc.get(prev).push(v);
        extPred.get(v).push(prev);
      }
    }
  }

  // 4. Barycentre sweeps (forward and backward) to minimize edge crossings.
  const sweeps = 6;
  for (let s = 0; s < sweeps; s++) {
    // Forward sweep
    for (let l = 1; l <= maxLayer; l++) {
      const prevPos = new Map(layers[l - 1].map((id, idx) => [id, idx]));
      const curPos = new Map(layers[l].map((id, idx) => [id, idx]));
      layers[l].sort((a, b) => {
        const pa = extPred.get(a).filter((p) => prevPos.has(p));
        const pb = extPred.get(b).filter((p) => prevPos.has(p));
        const ba = pa.length > 0 ? pa.reduce((acc, p) => acc + prevPos.get(p), 0) / pa.length : curPos.get(a);
        const bb = pb.length > 0 ? pb.reduce((acc, p) => acc + prevPos.get(p), 0) / pb.length : curPos.get(b);
        if (Math.abs(ba - bb) > 1e-6) return ba - bb;
        return curPos.get(a) - curPos.get(b);
      });
    }
    // Backward sweep
    for (let l = maxLayer - 1; l >= 0; l--) {
      const nextPos = new Map(layers[l + 1].map((id, idx) => [id, idx]));
      const curPos = new Map(layers[l].map((id, idx) => [id, idx]));
      layers[l].sort((a, b) => {
        const sa = extSucc.get(a).filter((n) => nextPos.has(n));
        const sb = extSucc.get(b).filter((n) => nextPos.has(n));
        const ba = sa.length > 0 ? sa.reduce((acc, n) => acc + nextPos.get(n), 0) / sa.length : curPos.get(a);
        const bb = sb.length > 0 ? sb.reduce((acc, n) => acc + nextPos.get(n), 0) / sb.length : curPos.get(b);
        if (Math.abs(ba - bb) > 1e-6) return ba - bb;
        return curPos.get(a) - curPos.get(b);
      });
    }
  }

  // Strip dummy nodes and compact real nodes within each layer.
  const realLayers = layers.map((arr) => arr.filter((id) => !isDummy.has(id)));
  const maxNodesInLayer = Math.max(1, ...realLayers.map((arr) => arr.length));

  const cells = new Map();
  for (let l = 0; l < realLayers.length; l++) {
    const arr = realLayers[l];
    // Center shorter layers vertically (in logical secondary slots as fractional row).
    const offset = (maxNodesInLayer - arr.length) / 2;
    for (let i = 0; i < arr.length; i++) {
      cells.set(arr[i], { col: l, row: offset + i });
    }
  }

  return { cells, cols: realLayers.length, rows: maxNodesInLayer };
}

function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function segIntersectsRect(x1, y1, x2, y2, rx, ry, rw, rh) {
  // Liang-Barsky / parametric clipping test for segment [p1, p2] vs AABB.
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const checks = [
    [-dx, x1 - rx],
    [dx, rx + rw - x1],
    [-dy, y1 - ry],
    [dy, ry + rh - y1],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function estimateWrappedLines(text, innerW, charW) {
  const s = String(text || '').trim();
  if (!s) return 0;
  const words = s.split(/\s+/);
  let lines = 1;
  let curW = 0;
  for (const w of words) {
    const ww = w.length * charW;
    if (curW === 0) {
      if (ww > innerW) {
        const extra = Math.ceil(ww / innerW) - 1;
        lines += extra;
        curW = ww - extra * innerW;
      } else {
        curW = ww;
      }
    } else if (curW + charW + ww <= innerW) {
      curW += charW + ww;
    } else {
      lines++;
      if (ww > innerW) {
        const extra = Math.ceil(ww / innerW) - 1;
        lines += extra;
        curW = ww - extra * innerW;
      } else {
        curW = ww;
      }
    }
  }
  return lines;
}

function estimateRequiredNodeHeight(nodes, nodeW) {
  const innerW = Math.max(40, nodeW - 20);
  let maxH = 0;
  for (const n of nodes) {
    if (!n || (!n.label && !n.sublabel)) continue;
    const labelLines = estimateWrappedLines(n.label, innerW, 13.8);
    const subLines = estimateWrappedLines(n.sublabel, innerW, 12.8);
    const totalLines = labelLines + subLines;
    if (totalLines > 0) {
      const h = Math.ceil(22 + totalLines * 29 + (subLines > 0 ? 4 : 0));
      if (h > maxH) maxH = h;
    }
  }
  return maxH;
}

/**
 * Compute layered graph layout inside `{ width, height }`.
 *
 * @param {object} opts
 * @param {Array<{id: string}>} opts.nodes
 * @param {Array<{from: string, to: string}>} opts.edges
 * @param {'lr'|'tb'} [opts.direction='lr']
 * @param {number} [opts.width=1680]
 * @param {number} [opts.height=680]
 * @returns {{ nodes: Array<{id: string, x: number, y: number, w: number, h: number}>, edges: Array<{from: string, to: string, points: Array<{x: number, y: number}>}> }}
 */
export function layoutGraph({
  nodes = [],
  edges = [],
  direction = 'lr',
  width = 1680,
  height = 680,
} = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const isTB = direction === 'tb';
  const nodeIds = nodes.map((n) => n.id);
  const nodeSet = new Set(nodeIds);
  const indexById = new Map(nodeIds.map((id, i) => [id, i]));
  const validEdges = (edges || []).filter((e) => nodeSet.has(e.from) && nodeSet.has(e.to));

  const hasSelfLoop = new Set(validEdges.filter((e) => e.from === e.to).map((e) => e.from));
  const rawComponents = findWeakComponents(nodeIds, validEdges);

  // Separate isolated singletons (no edges at all) into a clean rectangular grid block.
  const connectedComps = [];
  const isolatedIds = [];
  for (const comp of rawComponents) {
    if (comp.length === 1 && !hasSelfLoop.has(comp[0])) {
      isolatedIds.push(comp[0]);
    } else {
      connectedComps.push(comp);
    }
  }

  const blocks = connectedComps.map((comp) => layoutComponent(comp, validEdges, indexById));

  if (isolatedIds.length > 0) {
    const count = isolatedIds.length;
    const gridCols = isTB
      ? Math.ceil(Math.sqrt(count))
      : Math.max(1, Math.min(count, Math.ceil(Math.sqrt(count * 1.4))));
    const gridRows = Math.ceil(count / gridCols);
    const cells = new Map();
    for (let i = 0; i < count; i++) {
      const r = Math.floor(i / gridCols);
      const c = i % gridCols;
      // In logical coordinates, col = primary, row = secondary.
      if (isTB) {
        cells.set(isolatedIds[i], { col: r, row: c });
      } else {
        cells.set(isolatedIds[i], { col: c, row: r });
      }
    }
    blocks.push({
      cells,
      cols: isTB ? gridRows : gridCols,
      rows: isTB ? gridCols : gridRows,
    });
  }

  // Combine blocks cleanly along the secondary axis (stacked vertically for 'lr', side-by-side for 'tb')
  // unless stacking makes secondary span too tall/wide; if many small blocks, wrap them into a grid.
  const globalCells = new Map();
  let totalPrimary = 0;
  let totalSecondary = 0;

  // Sort larger blocks first for tidy layout while keeping determinism.
  const orderedBlocks = [...blocks];
  const blockGap = 1; // 1 cell gap? No, cell coordinates are exact grid indices; adjacent blocks share gapY/gapX spacing cleanly!
  void blockGap;

  // Pack blocks vertically in secondary direction.
  for (const blk of orderedBlocks) {
    totalPrimary = Math.max(totalPrimary, blk.cols);
  }
  let secCursor = 0;
  for (const blk of orderedBlocks) {
    const priOffset = (totalPrimary - blk.cols) / 2;
    for (const [id, pos] of blk.cells.entries()) {
      globalCells.set(id, {
        pri: priOffset + pos.col,
        sec: secCursor + pos.row,
      });
    }
    secCursor += blk.rows;
  }
  totalSecondary = Math.max(1, secCursor);

  // Map logical (pri, sec) to physical (gridX, gridY) counts.
  const gridCols = isTB ? totalSecondary : totalPrimary;
  const gridRows = isTB ? totalPrimary : totalSecondary;

  const padX = clamp(Math.round(width * 0.02), 8, 28);
  const padY = clamp(Math.round(height * 0.025), 8, 24);
  const innerW = Math.max(4, width - 2 * padX);
  const innerH = Math.max(4, height - 2 * padY);

  // Reserve space for gaps so edge routing and label chips fit cleanly on their edges,
  // while keeping nodes wide/tall enough to fit wrapped 24px text without clipping.
  const maxEdgeLabelLen = (validEdges || []).reduce(
    (m, e) => Math.max(m, typeof e.label === 'string' ? e.label.trim().length : 0),
    0
  );

  let gapX = 0;
  if (gridCols > 1) {
    const shareX = gridCols >= 6 ? 0.24 : gridCols >= 5 ? 0.30 : isTB ? 0.16 : 0.38;
    const maxGapX = Math.floor((innerW * shareX) / (gridCols - 1));
    const desiredLabelGapX =
      !isTB && gridCols <= 4 && maxEdgeLabelLen > 0
        ? Math.min(225, Math.max(175, maxEdgeLabelLen * 11 + 40))
        : 0;
    const idealGapX = Math.max(
      desiredLabelGapX,
      Math.floor(innerW / (gridCols * (isTB ? 4.2 : 2.15)))
    );
    gapX = clamp(idealGapX, Math.min(20, maxGapX), Math.max(1, maxGapX));
    gapX = Math.min(gapX, isTB ? 110 : gridCols <= 4 ? 225 : 120);
  }

  let gapY = 0;
  if (gridRows > 1) {
    const shareY = gridRows >= 7 ? 0.14 : gridRows >= 5 ? 0.22 : 0.34;
    const maxGapY = Math.floor((innerH * shareY) / (gridRows - 1));
    const idealGapY = Math.floor(innerH / (gridRows * 2.3));
    gapY = clamp(idealGapY, Math.min(14, maxGapY), Math.max(1, maxGapY));
    gapY = Math.min(gapY, gridRows <= 2 ? 120 : 80);
  }

  const rawNodeW = (innerW - (gridCols - 1) * gapX) / gridCols;
  const maxNodeWCap = isTB
    ? (gridCols <= 3 ? 520 : gridCols === 4 ? 380 : 280)
    : (gridCols <= 2 ? 440 : gridCols <= 4 ? 360 : 280);
  const nodeW = Math.max(4, Math.min(rawNodeW, maxNodeWCap));

  const neededH = estimateRequiredNodeHeight(nodes, nodeW);
  let rawNodeH = (innerH - (gridRows - 1) * gapY) / gridRows;
  if (gridRows > 1 && neededH > rawNodeH) {
    const minGapY = Math.min(gapY, gridRows >= 7 ? 14 : 20);
    const maxFittingGapY = Math.floor((innerH - gridRows * neededH) / (gridRows - 1));
    gapY = Math.max(minGapY, Math.min(gapY, maxFittingGapY));
    rawNodeH = (innerH - (gridRows - 1) * gapY) / gridRows;
  }

  // Fixed node size across the graph; scale up small graphs cleanly and allow narrow multi-layer nodes
  // sufficient vertical height to hold wrapped 24px labels + sublabels without clipping.
  const baseMaxHCap = gridRows === 1 ? 164 : gridRows === 2 ? 190 : gridRows === 3 ? 175 : 150;
  const effectiveHCap = Math.max(baseMaxHCap, neededH + 10);
  const nodeH = Math.max(4, Math.min(rawNodeH, effectiveHCap));

  // Re-expand gaps gently if nodes were capped, up to comfortable spacing, and center the whole diagram.
  const usedW = gridCols * nodeW + (gridCols - 1) * gapX;
  const usedH = gridRows * nodeH + (gridRows - 1) * gapY;
  const originX = padX + (innerW - usedW) / 2;
  const originY = padY + (innerH - usedH) / 2;

  const placedNodes = [];
  const boxById = new Map();

  for (const n of nodes) {
    const cell = globalCells.get(n.id);
    const gx = isTB ? cell.sec : cell.pri;
    const gy = isTB ? cell.pri : cell.sec;
    const x = Math.round((originX + gx * (nodeW + gapX)) * 100) / 100;
    const y = Math.round((originY + gy * (nodeH + gapY)) * 100) / 100;
    const w = Math.round(nodeW * 100) / 100;
    const h = Math.round(nodeH * 100) / 100;
    const box = { id: n.id, x, y, w, h, gx, gy };
    placedNodes.push({ id: n.id, x, y, w, h });
    boxById.set(n.id, box);
  }

  // Compute port distributions per node face so parallel/fan-out edges spread cleanly.
  const outEdgesByNode = new Map(nodeIds.map((id) => [id, []]));
  const inEdgesByNode = new Map(nodeIds.map((id) => [id, []]));

  validEdges.forEach((e, idx) => {
    if (e.from === e.to) return;
    outEdgesByNode.get(e.from).push({ e, idx });
    inEdgesByNode.get(e.to).push({ e, idx });
  });

  for (const list of outEdgesByNode.values()) {
    list.sort((a, b) => {
      const ba = boxById.get(a.e.to);
      const bb = boxById.get(b.e.to);
      return isTB ? ba.x - bb.x : ba.y - bb.y;
    });
  }
  for (const list of inEdgesByNode.values()) {
    list.sort((a, b) => {
      const ba = boxById.get(a.e.from);
      const bb = boxById.get(b.e.from);
      return isTB ? ba.x - bb.x : ba.y - bb.y;
    });
  }

  const outPortOffset = new Map();
  for (const list of outEdgesByNode.values()) {
    const n = list.length;
    list.forEach((item, rank) => {
      const frac = n <= 1 ? 0 : (rank / (n - 1) - 0.5) * 0.52;
      outPortOffset.set(item.idx, frac);
    });
  }
  const inPortOffset = new Map();
  for (const list of inEdgesByNode.values()) {
    const n = list.length;
    list.forEach((item, rank) => {
      const frac = n <= 1 ? 0 : (rank / (n - 1) - 0.5) * 0.52;
      inPortOffset.set(item.idx, frac);
    });
  }

  const margin = Math.min(6, padX * 0.5, padY * 0.5);
  const clampPt = (pt) => ({
    x: Math.round(clamp(pt.x, margin, width - margin) * 100) / 100,
    y: Math.round(clamp(pt.y, margin, height - margin) * 100) / 100,
  });

  // Collect candidate bypass lanes along secondary axis (y for lr, x for tb).
  const secCoords = [...new Set(placedNodes.map((b) => (isTB ? b.x : b.y)))].sort((a, b) => a - b);
  const secSize = isTB ? nodeW : nodeH;
  const candidateLanes = [];
  if (secCoords.length > 0) {
    // Outer top/left lane and bottom/right lane.
    const topLane = Math.max(margin, secCoords[0] - Math.max(12, (isTB ? padX : padY) * 0.55));
    const botLane = Math.min(
      (isTB ? width : height) - margin,
      secCoords[secCoords.length - 1] + secSize + Math.max(12, (isTB ? padX : padY) * 0.55)
    );
    candidateLanes.push(topLane, botLane);
    for (let i = 0; i < secCoords.length - 1; i++) {
      const mid = (secCoords[i] + secSize + secCoords[i + 1]) / 2;
      candidateLanes.push(mid);
    }
  }

  function findClearLane(minPri, maxPri, preferredSec, ignoreIds) {
    const clearance = Math.min(8, Math.max(2, (isTB ? gapX : gapY) * 0.25));
    const sorted = [...candidateLanes].sort(
      (a, b) => Math.abs(a - preferredSec) - Math.abs(b - preferredSec)
    );
    for (const lane of sorted) {
      let blocked = false;
      for (const b of placedNodes) {
        if (ignoreIds.has(b.id)) continue;
        if (isTB) {
          // lane is X, span is [minPri, maxPri] in Y
          if (rectsOverlap(lane - clearance, minPri, clearance * 2, maxPri - minPri, b.x, b.y, b.w, b.h)) {
            blocked = true;
            break;
          }
        } else {
          // lane is Y, span is [minPri, maxPri] in X
          if (rectsOverlap(minPri, lane - clearance, maxPri - minPri, clearance * 2, b.x, b.y, b.w, b.h)) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) return lane;
    }
    return sorted[0] ?? preferredSec;
  }

  let laneUsageCount = 0;

  const placedEdges = validEdges.map((e, idx) => {
    const u = boxById.get(e.from);
    const v = boxById.get(e.to);

    if (e.from === e.to) {
      // Self-loop above node (or below if too close to top).
      const loopSpace = Math.min(28, Math.max(10, padY * 0.6));
      const goAbove = u.y - loopSpace >= margin;
      const ly = goAbove ? u.y - loopSpace : u.y + u.h + loopSpace;
      const pts = [
        { x: u.x + u.w * 0.7, y: goAbove ? u.y : u.y + u.h },
        { x: u.x + u.w * 0.85, y: ly },
        { x: u.x + u.w * 0.15, y: ly },
        { x: u.x + u.w * 0.3, y: goAbove ? u.y : u.y + u.h },
      ].map(clampPt);
      return { from: e.from, to: e.to, points: pts };
    }

    const outFrac = outPortOffset.get(idx) ?? 0;
    const inFrac = inPortOffset.get(idx) ?? 0;

    if (!isTB) {
      // Left-to-right
      const isForward = v.x >= u.x + u.w - 1;
      const start = { x: u.x + u.w, y: u.y + u.h * (0.5 + outFrac) };
      const end = { x: v.x, y: v.y + v.h * (0.5 + inFrac) };

      if (isForward) {
        // Check if direct path intersects any intermediate node.
        const padNode = Math.min(8, Math.max(2, gapY * 0.2));
        let hitsNode = false;
        for (const b of placedNodes) {
          if (b.id === u.id || b.id === v.id) continue;
          if (
            segIntersectsRect(
              start.x + 2,
              start.y,
              end.x - 2,
              end.y,
              b.x - padNode,
              b.y - padNode,
              b.w + 2 * padNode,
              b.h + 2 * padNode
            )
          ) {
            hitsNode = true;
            break;
          }
        }
        if (!hitsNode) {
          return { from: e.from, to: e.to, points: [start, end].map(clampPt) };
        }

        // Route via a clear horizontal lane.
        const stub = Math.min(24, Math.max(8, gapX * 0.36));
        const sx = start.x + stub;
        const ex = end.x - stub;
        const prefY = (start.y + end.y) / 2;
        const laneY = findClearLane(sx, ex, prefY, new Set([u.id, v.id])) + ((laneUsageCount++ % 3) - 1) * 3;
        return {
          from: e.from,
          to: e.to,
          points: [
            start,
            { x: sx, y: start.y },
            { x: sx, y: laneY },
            { x: ex, y: laneY },
            { x: ex, y: end.y },
            end,
          ].map(clampPt),
        };
      }

      // Back-edge or same-column edge in LR.
      const stub = Math.min(26, Math.max(10, (gapX || padX) * 0.42));
      const sx = Math.min(width - margin, start.x + stub);
      const ex = Math.max(margin, end.x - stub);
      const minX = Math.min(sx, ex);
      const maxX = Math.max(sx, ex);
      const prefY = Math.min(u.y, v.y) - 20;
      const laneY = findClearLane(minX, maxX, prefY, new Set()) + ((laneUsageCount++ % 3) - 1) * 4;
      return {
        from: e.from,
        to: e.to,
        points: [
          start,
          { x: sx, y: start.y },
          { x: sx, y: laneY },
          { x: ex, y: laneY },
          { x: ex, y: end.y },
          end,
        ].map(clampPt),
      };
    }

    // Top-to-bottom
    const isForward = v.y >= u.y + u.h - 1;
    const start = { x: u.x + u.w * (0.5 + outFrac), y: u.y + u.h };
    const end = { x: v.x + v.w * (0.5 + inFrac), y: v.y };

    if (isForward) {
      const padNode = Math.min(8, Math.max(2, gapX * 0.2));
      let hitsNode = false;
      for (const b of placedNodes) {
        if (b.id === u.id || b.id === v.id) continue;
        if (
          segIntersectsRect(
            start.x,
            start.y + 2,
            end.x,
            end.y - 2,
            b.x - padNode,
            b.y - padNode,
            b.w + 2 * padNode,
            b.h + 2 * padNode
          )
        ) {
          hitsNode = true;
          break;
        }
      }
      if (!hitsNode) {
        return { from: e.from, to: e.to, points: [start, end].map(clampPt) };
      }

      const stub = Math.min(22, Math.max(8, gapY * 0.36));
      const sy = start.y + stub;
      const ey = end.y - stub;
      const prefX = (start.x + end.x) / 2;
      const laneX = findClearLane(sy, ey, prefX, new Set([u.id, v.id])) + ((laneUsageCount++ % 3) - 1) * 3;
      return {
        from: e.from,
        to: e.to,
        points: [
          start,
          { x: start.x, y: sy },
          { x: laneX, y: sy },
          { x: laneX, y: ey },
          { x: end.x, y: ey },
          end,
        ].map(clampPt),
      };
    }

    // Back-edge or same-row edge in TB.
    const stub = Math.min(22, Math.max(10, (gapY || padY) * 0.42));
    const sy = Math.min(height - margin, start.y + stub);
    const ey = Math.max(margin, end.y - stub);
    const minY = Math.min(sy, ey);
    const maxY = Math.max(sy, ey);
    const prefX = Math.max(u.x + u.w, v.x + v.w) + 20;
    const laneX = findClearLane(minY, maxY, prefX, new Set()) + ((laneUsageCount++ % 3) - 1) * 4;
    return {
      from: e.from,
      to: e.to,
      points: [
        start,
        { x: start.x, y: sy },
        { x: laneX, y: sy },
        { x: laneX, y: ey },
        { x: end.x, y: ey },
        end,
      ].map(clampPt),
    };
  });

  return { nodes: placedNodes, edges: placedEdges };
}
