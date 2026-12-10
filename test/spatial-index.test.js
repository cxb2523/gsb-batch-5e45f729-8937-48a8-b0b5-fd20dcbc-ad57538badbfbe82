/**
 * Reproducible verification for the quadtree/octree stale-record fix.
 *
 * Usage:
 *   node test/spatial-index.test.js            # test the working tree (src/)
 *   node test/spatial-index.test.js --root DIR # test sources under DIR (same layout as src/)
 *
 * To compare before/after the fix:
 *   mkdir /tmp/before/src/syngen/tool -p
 *   git show HEAD:src/syngen/const.js            > /tmp/before/src/syngen/const.js
 *   git show HEAD:src/syngen/fn.js               > /tmp/before/src/syngen/fn.js
 *   git show HEAD:src/syngen/tool/quadtree.js    > /tmp/before/src/syngen/tool/quadtree.js
 *   git show HEAD:src/syngen/tool/octree.js      > /tmp/before/src/syngen/tool/octree.js
 *   node test/spatial-index.test.js --root /tmp/before   # expect FAILURES
 *   node test/spatial-index.test.js                      # expect ALL PASS
 */
'use strict'

const fs = require('fs')
const path = require('path')
const vm = require('vm')

const rootArg = process.argv.indexOf('--root')
const root = rootArg != -1
  ? path.resolve(process.argv[rootArg + 1])
  : path.resolve(__dirname, '..')

// Load the library sources into a minimal global `syngen` (browser-free harness)
globalThis.syngen = {tool: {}}

for (const file of [
  'src/syngen/const.js',
  'src/syngen/fn.js',
  'src/syngen/tool/quadtree.js',
  'src/syngen/tool/octree.js',
]) {
  const filename = path.join(root, file)
  vm.runInThisContext(fs.readFileSync(filename, 'utf8'), {filename})
}

console.log(`Testing sources under: ${root}\n`)

// --- Tiny test harness -------------------------------------------------------

let failures = 0

function test(name, fn) {
  try {
    fn()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

function assertSetEqual(actual, expected, message) {
  const a = new Set(actual)
  const e = new Set(expected)
  assert(
    actual.length == expected.length && a.size == e.size && [...e].every((item) => a.has(item)),
    `${message}\n       expected ${expected.length} item(s), got ${actual.length} (duplicates or mismatched members)`
  )
}

// Deterministic PRNG so every run reproduces exactly
function mulberry32(seed) {
  return function () {
    seed |= 0
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// --- Tree adapters so 2D and 3D share the same test logic --------------------

const trees = {
  quadtree: {
    label: 'quadtree (2D)',
    create: () => syngen.tool.quadtree.create({height: 1000, width: 1000, x: 0, y: 0}),
    makeItem: (rand) => ({x: rand() * 1000, y: rand() * 1000}),
    move: (item, rand) => {
      item.x = rand() * 1000
      item.y = rand() * 1000
    },
    rectAround: (item, r) => ({height: r * 2, width: r * 2, x: item.x - r, y: item.y - r}),
    wholeSpace: {height: 1000, width: 1000, x: 0, y: 0},
    randomRect: (rand) => {
      const x = rand() * 900, y = rand() * 900
      return {height: 50 + rand() * 100, width: 50 + rand() * 100, x, y}
    },
    inRect: (item, r) =>
      item.x >= r.x && item.x <= r.x + r.width && item.y >= r.y && item.y <= r.y + r.height,
  },
  octree: {
    label: 'octree (3D)',
    create: () => syngen.tool.octree.create({depth: 1000, height: 1000, width: 1000, x: 0, y: 0, z: 0}),
    makeItem: (rand) => ({x: rand() * 1000, y: rand() * 1000, z: rand() * 1000}),
    move: (item, rand) => {
      item.x = rand() * 1000
      item.y = rand() * 1000
      item.z = rand() * 1000
    },
    rectAround: (item, r) => ({depth: r * 2, height: r * 2, width: r * 2, x: item.x - r, y: item.y - r, z: item.z - r}),
    wholeSpace: {depth: 1000, height: 1000, width: 1000, x: 0, y: 0, z: 0},
    randomRect: (rand) => {
      const x = rand() * 900, y = rand() * 900, z = rand() * 900
      return {depth: 50 + rand() * 100, height: 50 + rand() * 100, width: 50 + rand() * 100, x, y, z}
    },
    inRect: (item, r) =>
      item.x >= r.x && item.x <= r.x + r.width
      && item.y >= r.y && item.y <= r.y + r.height
      && item.z >= r.z && item.z <= r.z + r.depth,
  },
}

function countNodes(tree) {
  let count = 1
  for (const node of tree.nodes) {
    count += countNodes(node)
  }
  return count
}

function countRecords(tree) {
  let count = tree.items.length
  for (const node of tree.nodes) {
    count += countRecords(node)
  }
  return count
}

// --- Performance-only demonstration -------------------------------------------
// Skips correctness assertions and isolates query-time growth under churn.
// On pre-fix sources this shows records/nodes accumulating and queries slowing.

if (process.argv.includes('--perf-only')) {
  for (const [key, T] of Object.entries(trees)) {
    const rand = mulberry32(6)
    const tree = T.create()
    const live = new Set()

    for (let i = 0; i < 2000; i++) {
      const item = T.makeItem(rand)
      tree.insert(item)
      live.add(item)
    }

    const rounds = 100
    const timings = []

    for (let round = 0; round < rounds; round++) {
      for (const item of [...live].slice(0, 400)) {
        T.move(item, rand)
        tree.insert(item)
      }
      for (const item of [...live].slice(0, 200)) {
        tree.remove(item)
        live.delete(item)
      }
      for (let i = 0; i < 200; i++) {
        const item = T.makeItem(rand)
        tree.insert(item)
        live.add(item)
      }

      // Whole-space queries visit every node and record the tree still holds,
      // so accumulated stale records/empty nodes show up directly as query time
      const start = process.hrtime.bigint()
      for (let q = 0; q < 20; q++) {
        tree.retrieve(T.wholeSpace)
      }
      timings.push(Number(process.hrtime.bigint() - start) / 1e6)
    }

    console.log(
      `  ${key}: ${live.size} live items | records stored: ${countRecords(tree)} | nodes: ${countNodes(tree)}\n` +
      `     query batch (20 whole-space queries): round 1 = ${timings[0].toFixed(1)}ms, round 25 = ${timings[24].toFixed(1)}ms, round 50 = ${timings[49].toFixed(1)}ms, round 100 = ${timings[99].toFixed(1)}ms`
    )
  }
  process.exit(0)
}

// --- Correctness suite -------------------------------------------------------

for (const [key, T] of Object.entries(trees)) {
  console.log(`${T.label}:`)

  test(`${key}: duplicate insert at same position yields no duplicates`, () => {
    const tree = T.create()
    const item = T.makeItem(mulberry32(1))
    tree.insert(item).insert(item).insert(item)
    assertSetEqual(tree.retrieve(T.wholeSpace), [item], 'retrieve must return the item exactly once')
  })

  test(`${key}: re-insert after move removes the record from the old region`, () => {
    const rand = mulberry32(2)
    const tree = T.create()
    const item = T.makeItem(rand)
    tree.insert(item)
    const oldRect = T.rectAround(item, 10)
    T.move(item, rand)
    tree.insert(item) // supported move operation: mutate coordinates, re-insert
    assert(tree.retrieve(oldRect).length == 0, 'old region must not return the moved item')
    assertSetEqual(tree.retrieve(T.rectAround(item, 10)), [item], 'new region must return the moved item')
    assertSetEqual(tree.retrieve(T.wholeSpace), [item], 'whole space must contain the item exactly once')
  })

  test(`${key}: remove after move still removes the stale record`, () => {
    const rand = mulberry32(3)
    const tree = T.create()
    // Enough items to force the tree to split into child nodes
    const items = Array.from({length: 100}, () => T.makeItem(rand))
    for (const item of items) {
      tree.insert(item)
    }
    const victim = items[0]
    T.move(victim, rand) // coordinates changed without re-insert (external mutation)
    tree.remove(victim)
    const remaining = tree.retrieve(T.wholeSpace)
    assert(!remaining.includes(victim), 'removed item must not appear anywhere after it moved')
    assert(remaining.length == 99, `expected 99 items after removal, got ${remaining.length} (stale record left behind)`)
  })

  test(`${key}: removed items are gone from retrieve and find`, () => {
    const rand = mulberry32(4)
    const tree = T.create()
    const items = Array.from({length: 50}, () => T.makeItem(rand))
    for (const item of items) {
      tree.insert(item)
    }
    const victim = items[25]
    tree.remove(victim)
    assert(!tree.retrieve(T.wholeSpace).includes(victim), 'retrieve must not return the removed item')
    assert(tree.find(victim, Infinity) !== victim, 'find must not return the removed item')
    assert(tree.retrieve(T.rectAround(victim, 1000)).every((item) => item !== victim), 'region query must not return the removed item')
  })

  test(`${key}: randomized churn matches a brute-force reference model`, () => {
    const rand = mulberry32(5)
    const tree = T.create()
    const live = new Set()

    for (let op = 0; op < 3000; op++) {
      const roll = rand()

      if (roll < 0.35 || live.size == 0) {
        const item = T.makeItem(rand)
        tree.insert(item)
        live.add(item)
      } else if (roll < 0.7) {
        const item = [...live][Math.floor(rand() * live.size)]
        T.move(item, rand)
        tree.insert(item) // move = mutate + re-insert
      } else {
        const item = [...live][Math.floor(rand() * live.size)]
        tree.remove(item)
        live.delete(item)
      }

      if (op % 100 == 0) {
        const rect = T.randomRect(rand)
        const expected = [...live].filter((item) => T.inRect(item, rect))
        assertSetEqual(tree.retrieve(rect), expected, `retrieve mismatch after ${op} ops`)
      }
    }

    assertSetEqual(
      tree.retrieve(T.wholeSpace),
      [...live],
      'whole-space retrieve must equal the live set after churn'
    )
  })

  console.log('')
}

// --- Performance / structural stability suite --------------------------------

console.log('Churn stability (query time must not grow with history):')

for (const [key, T] of Object.entries(trees)) {
  test(`${key}: repeated move/delete churn leaves no stale records or empty nodes`, () => {
    const rand = mulberry32(6)
    const tree = T.create()
    const live = new Set()
    let nextId = 0

    const spawn = () => {
      const item = T.makeItem(rand)
      item.id = nextId++
      tree.insert(item)
      live.add(item)
      return item
    }

    for (let i = 0; i < 2000; i++) {
      spawn()
    }

    const rounds = 30
    const queriesPerRound = 100
    const timings = []

    for (let round = 0; round < rounds; round++) {
      // Move 20% of the population
      for (const item of [...live].slice(0, 400)) {
        T.move(item, rand)
        tree.insert(item)
      }

      // Delete 10% and replace them with fresh items
      for (const item of [...live].slice(0, 200)) {
        tree.remove(item)
        live.delete(item)
      }
      for (let i = 0; i < 200; i++) {
        spawn()
      }

      // Time a fixed batch of range queries and verify each against brute force
      const start = process.hrtime.bigint()

      for (let q = 0; q < queriesPerRound; q++) {
        const rect = T.randomRect(rand)
        const expected = [...live].filter((item) => T.inRect(item, rect))
        assertSetEqual(tree.retrieve(rect), expected, `query mismatch in round ${round}`)
      }

      timings.push(Number(process.hrtime.bigint() - start) / 1e6)
    }

    // Structural invariants: no stale records, no unbounded empty-node buildup
    assertSetEqual(tree.retrieve(T.wholeSpace), [...live], 'whole-space retrieve must equal the live set')
    assert(
      tree.itemMap.size == live.size,
      `internal registry holds ${tree.itemMap.size} records but only ${live.size} items are live (stale records)`
    )

    const nodes = countNodes(tree)
    console.log(`       ${key}: ${live.size} live items, ${nodes} tree nodes, query batch: first round ${timings[0].toFixed(1)}ms, last round ${timings[rounds - 1].toFixed(1)}ms`)

    assert(
      nodes <= live.size * 2,
      `tree accumulated ${nodes} nodes for ${live.size} live items (empty nodes are not being collapsed)`
    )

    const growth = timings[rounds - 1] / Math.max(timings[0], 0.0001)
    assert(
      growth < 5,
      `query time grew ${growth.toFixed(1)}x between the first and last round (history-dependent slowdown)`
    )
  })
}

console.log('')

if (failures) {
  console.error(`${failures} test(s) FAILED`)
  process.exit(1)
}

console.log('All tests passed')
