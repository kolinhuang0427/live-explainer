import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph } from '../plugin/player/stage/lib/graph-layout.js';

function assertValidLayout(result, expectedNodeCount, expectedEdgeCount, width, height, label) {
  assert.equal(result.nodes.length, expectedNodeCount, `${label}: node count`);
  assert.equal(result.edges.length, expectedEdgeCount, `${label}: edge count`);

  if (expectedNodeCount === 0) return;

  const firstW = result.nodes[0].w;
  const firstH = result.nodes[0].h;
  assert.ok(firstW > 0 && firstH > 0, `${label}: positive node size`);

  for (const n of result.nodes) {
    assert.equal(n.w, firstW, `${label}: fixed node width for ${n.id}`);
    assert.equal(n.h, firstH, `${label}: fixed node height for ${n.id}`);
    assert.ok(n.x >= 0, `${label}: ${n.id}.x (${n.x}) >= 0`);
    assert.ok(n.y >= 0, `${label}: ${n.id}.y (${n.y}) >= 0`);
    assert.ok(n.x + n.w <= width + 1e-6, `${label}: ${n.id} right (${n.x + n.w}) <= ${width}`);
    assert.ok(n.y + n.h <= height + 1e-6, `${label}: ${n.id} bottom (${n.y + n.h}) <= ${height}`);
  }

  // Pairwise non-overlap check
  for (let i = 0; i < result.nodes.length; i++) {
    for (let j = i + 1; j < result.nodes.length; j++) {
      const a = result.nodes[i];
      const b = result.nodes[j];
      const overlapX = a.x < b.x + b.w && a.x + a.w > b.x;
      const overlapY = a.y < b.y + b.h && a.y + a.h > b.y;
      assert.ok(!(overlapX && overlapY), `${label}: ${a.id} overlaps ${b.id}`);
    }
  }

  for (const e of result.edges) {
    assert.ok(Array.isArray(e.points) && e.points.length >= 2, `${label}: edge ${e.from}->${e.to} has >= 2 points`);
    for (const pt of e.points) {
      assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y), `${label}: finite coords`);
      assert.ok(pt.x >= 0 && pt.x <= width, `${label}: pt.x (${pt.x}) in [0, ${width}]`);
      assert.ok(pt.y >= 0 && pt.y <= height, `${label}: pt.y (${pt.y}) in [0, ${height}]`);
    }
  }
}

const SHAPES = [
  {
    name: '1. linear chain (5 nodes, lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
    ],
  },
  {
    name: '2. linear chain (5 nodes, tb)',
    direction: 'tb',
    width: 1680,
    height: 680,
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
    ],
  },
  {
    name: '3. binary tree (7 nodes, tb)',
    direction: 'tb',
    width: 1680,
    height: 680,
    nodes: [
      { id: 'r' }, { id: 'l' }, { id: 'ri' },
      { id: 'll' }, { id: 'lr' }, { id: 'rl' }, { id: 'rr' },
    ],
    edges: [
      { from: 'r', to: 'l' },
      { from: 'r', to: 'ri' },
      { from: 'l', to: 'll' },
      { from: 'l', to: 'lr' },
      { from: 'ri', to: 'rl' },
      { from: 'ri', to: 'rr' },
    ],
  },
  {
    name: '4. diamond DAG (4 nodes, lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [{ id: 'in' }, { id: 'top' }, { id: 'bot' }, { id: 'out' }],
    edges: [
      { from: 'in', to: 'top' },
      { from: 'in', to: 'bot' },
      { from: 'top', to: 'out' },
      { from: 'bot', to: 'out' },
    ],
  },
  {
    name: '5. 3-node cycle (lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'a' },
    ],
  },
  {
    name: '6. multi-cycle feedback graph (tb)',
    direction: 'tb',
    width: 1400,
    height: 700,
    nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'n4' }, { id: 'n5' }],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
      { from: 'n3', to: 'n4' },
      { from: 'n4', to: 'n2' },
      { from: 'n3', to: 'n5' },
      { from: 'n5', to: 'n1' },
    ],
  },
  {
    name: '7. disconnected components + isolated nodes (lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [
      { id: 'a1' }, { id: 'a2' }, { id: 'a3' },
      { id: 'b1' }, { id: 'b2' },
      { id: 'iso1' }, { id: 'iso2' },
    ],
    edges: [
      { from: 'a1', to: 'a2' },
      { from: 'a2', to: 'a3' },
      { from: 'b1', to: 'b2' },
    ],
  },
  {
    name: '8. all 9 disconnected nodes (lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: Array.from({ length: 9 }, (_, i) => ({ id: `n${i}` })),
    edges: [],
  },
  {
    name: '9. all 9 disconnected nodes (tb)',
    direction: 'tb',
    width: 1680,
    height: 680,
    nodes: Array.from({ length: 9 }, (_, i) => ({ id: `n${i}` })),
    edges: [],
  },
  {
    name: '10. fan-out / fan-in hub (8 nodes, lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [
      { id: 'src' },
      { id: 'w1' }, { id: 'w2' }, { id: 'w3' }, { id: 'w4' }, { id: 'w5' },
      { id: 'agg' }, { id: 'sink' },
    ],
    edges: [
      { from: 'src', to: 'w1' },
      { from: 'src', to: 'w2' },
      { from: 'src', to: 'w3' },
      { from: 'src', to: 'w4' },
      { from: 'src', to: 'w5' },
      { from: 'w1', to: 'agg' },
      { from: 'w2', to: 'agg' },
      { from: 'w3', to: 'agg' },
      { from: 'w4', to: 'agg' },
      { from: 'w5', to: 'agg' },
      { from: 'agg', to: 'sink' },
    ],
  },
  {
    name: '11. 9-node 12-edge maximum (lr)',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [
      { id: 'cli' }, { id: 'gate' }, { id: 'schema' },
      { id: 'ground' }, { id: 'voice' }, { id: 'layout' },
      { id: 'store' }, { id: 'sse' }, { id: 'player' },
    ],
    edges: [
      { from: 'cli', to: 'gate' },
      { from: 'gate', to: 'schema' },
      { from: 'gate', to: 'ground' },
      { from: 'gate', to: 'voice' },
      { from: 'schema', to: 'layout' },
      { from: 'ground', to: 'layout' },
      { from: 'voice', to: 'layout' },
      { from: 'layout', to: 'store' },
      { from: 'store', to: 'sse' },
      { from: 'sse', to: 'player' },
      { from: 'cli', to: 'store' },
      { from: 'player', to: 'gate' },
    ],
  },
  {
    name: '12. 9-node 12-edge maximum (tb)',
    direction: 'tb',
    width: 1680,
    height: 680,
    nodes: [
      { id: 'cli' }, { id: 'gate' }, { id: 'schema' },
      { id: 'ground' }, { id: 'voice' }, { id: 'layout' },
      { id: 'store' }, { id: 'sse' }, { id: 'player' },
    ],
    edges: [
      { from: 'cli', to: 'gate' },
      { from: 'gate', to: 'schema' },
      { from: 'gate', to: 'ground' },
      { from: 'gate', to: 'voice' },
      { from: 'schema', to: 'layout' },
      { from: 'ground', to: 'layout' },
      { from: 'voice', to: 'layout' },
      { from: 'layout', to: 'store' },
      { from: 'store', to: 'sse' },
      { from: 'sse', to: 'player' },
      { from: 'cli', to: 'store' },
      { from: 'player', to: 'gate' },
    ],
  },
  {
    name: '13. self-loop + parallel edges + compact box',
    direction: 'lr',
    width: 640,
    height: 360,
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'a' },
      { from: 'a', to: 'b' },
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'a', to: 'c' },
    ],
  },
  {
    name: '14. skip-layer edge routes around intermediate node',
    direction: 'lr',
    width: 1680,
    height: 680,
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'a', to: 'c' },
    ],
  },
];

for (const shape of SHAPES) {
  test(`graph-layout: ${shape.name}`, () => {
    const res1 = layoutGraph({
      nodes: shape.nodes,
      edges: shape.edges,
      direction: shape.direction,
      width: shape.width,
      height: shape.height,
    });
    const res2 = layoutGraph({
      nodes: shape.nodes,
      edges: shape.edges,
      direction: shape.direction,
      width: shape.width,
      height: shape.height,
    });
    assertValidLayout(res1, shape.nodes.length, shape.edges.length, shape.width, shape.height, shape.name);
    assert.deepEqual(res1, res2, `${shape.name}: layout must be deterministic`);
  });
}

test('graph-layout: skip-layer edge detours around intermediate node B', () => {
  const res = layoutGraph({
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'a', to: 'c' },
    ],
    direction: 'lr',
    width: 1680,
    height: 680,
  });
  const b = res.nodes.find((n) => n.id === 'b');
  const skipEdge = res.edges.find((e) => e.from === 'a' && e.to === 'c');
  assert.ok(skipEdge.points.length > 2, 'skip edge should detour around intermediate node b');
  for (let i = 0; i < skipEdge.points.length - 1; i++) {
    const p1 = skipEdge.points[i];
    const p2 = skipEdge.points[i + 1];
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    const insideB = midX > b.x && midX < b.x + b.w && midY > b.y && midY < b.y + b.h;
    assert.equal(insideB, false, 'detoured edge segment must not pass through B');
  }
});

test('graph-layout: empty nodes returns empty layout', () => {
  const res = layoutGraph({ nodes: [], edges: [], width: 800, height: 400 });
  assert.deepEqual(res, { nodes: [], edges: [] });
});
