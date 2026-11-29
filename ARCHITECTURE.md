# converge: how it works

This document explains the internals end to end: the data model, the ops, why
replicas converge, how sync and partitions work, what the tests actually prove,
and where the limits are. It describes the code as it is. If a behavior is not
in `src/crdt.mjs` or `src/network.mjs`, it is not claimed here.

## What the system is

converge is a replicated text document. Several peers each hold a full copy of
the document, edit their copy locally with no coordination, and exchange edit
operations (ops) over a network that may reorder, duplicate, delay, or drop
messages for a while. The guarantee is narrow and specific: any two replicas
that have applied the same set of ops render the same text. There is no server,
no leader, and no merge step. Convergence is a property of how the document
orders its characters, not a procedure the peers run when they reconnect.

The price of that guarantee is also specific: characters are never really
removed (deletes are tombstones), the op log grows forever, and rendering walks
the whole tree every time. Those tradeoffs are listed under Limitations.

## Component map

| File | Responsibility |
| --- | --- |
| `src/crdt.mjs` | The document itself. Node storage, the insertion tree, op application, out-of-order buffering, snapshots. This is the only file with correctness weight. |
| `src/network.mjs` | A test and demo harness, not a transport layer. `Peer` wraps a `Document`; `Network` queues broadcasts and delivers them in order, shuffled and duplicated, or not at all while a peer is partitioned. |
| `bin/demo.mjs` | A scripted run of the network simulator with PASS/FAIL checks at the end of each stage. Exits non-zero if any check fails. |
| `tests/crdt.test.mjs` | 13 tests in three groups (sequential editing, replication, network simulation), run with `node --test`. |
| `web/app.mjs`, `web/index.html` | The interactive demo. Three peer panes in the browser, importing the same `src/crdt.mjs` the tests run. No separate browser implementation exists. |
| `server.js` | A zero-dependency static file server so the browser can load the ES modules. It holds no document state and plays no part in sync. |

## The data model

Every character is a node. A `Document` keeps:

- `nodes`: a `Map` from node id to `{ id, lamport, site, parent, value, deleted }`. `value` is a single character (one Unicode code point, because inserts iterate the string with `for...of`).
- `children`: a `Map` from a node id to the array of its child ids, kept sorted at all times (see the ordering rule below).
- `lamport`: the local Lamport clock, an integer starting at 0.
- `seenOps`: a `Set` of op ids already applied. This is what makes duplicate delivery a no-op.
- `pending`: an array of ops that arrived before something they depend on.
- `opLog`: every op this replica has applied, in application order. The op log is the sync payload and the closest thing the system has to storage.

Node ids are strings of the form `lamport:site`, built by the `nodeId`
function. Site ids are short names like `alice`. One virtual root node with id
`0:root` parents every character inserted at position 0, so the whole document
is a single tree.

### The ordering rule, and why replicas converge

Document order is a depth-first walk from the root (`visibleNodes`). At each
node, children are visited in the order stored in `children`, and that order is
maintained by `_addChild`, which sorts on every insertion with
`compareNodeIds`: higher Lamport timestamp first, then higher site id first
(string comparison, descending in both cases).

That is the whole convergence argument:

1. A node's parent is fixed when the op is created and never changes.
2. Sibling order is a function of the sibling ids only.
3. So the walk, and therefore the text, is a function of the set of nodes a
   replica holds, and nothing else. Arrival order can delay a node (it may sit
   in `pending`), but it cannot change where the node lands.

The Lamport clock exists only to order siblings. It is not a global order for
the document: tree position decides most of the layout, and the clock breaks
ties between inserts that share a parent. `tick()` increments the clock before
stamping a local op. When a remote op is applied, the clock becomes
`max(local, op.lamport)`, so the next local op stamps higher than anything this
replica has seen. Sibling comparisons parse the id back into its two parts,
which is why site ids must not contain a colon.

## Ops

There are two op types. Both carry a unique `opId` built from the author's
clock and site at creation time.

Insert op: `{ type: "insert", opId, nodeId, lamport, site, parent, value }`.
For inserts, `opId` and `nodeId` are the same string: the id of the character
being created. `parent` is the id of the node this character hangs from.

Delete op: `{ type: "delete", opId, lamport, site, target }`. Here `opId` is a
fresh id for the delete itself, and `target` is the id of the node to hide.

Ops are plain JSON-shaped objects. Nothing signs or validates them; see
Limitations.

### Creating inserts

`insert(pos, text)` takes a position in the visible text (tombstones do not
count) and throws `RangeError` outside `0..length`. The first character's
parent is the root for position 0, otherwise the visible node just before the
position. Each following character is parented to the character before it, so a
typed string forms a chain. Chaining matters for out-of-order delivery: if the
string arrives reversed, each character waits in `pending` for its parent, and
the string rebuilds in order as the chain resolves. It also means a concurrent
insert from another peer, parented to the same node, lands before or after the
whole string rather than interleaving inside it, because the walk finishes a
chain before moving to the next sibling.

### Creating deletes

`deleteRange(pos, count)` also works in visible positions, throws `RangeError`
if the range runs past the end, and emits one delete op per character. Applying
a delete sets the node's `deleted` flag to `true`. The node stays in `nodes`
and in `children`, and the walk still descends into its children, so text that
was anchored to a deleted character keeps its place. Deleting the same node
twice is harmless: the flag is already set. There is no undelete.

### Applying ops

`applyOp(op)` returns one of three strings:

- `"duplicate"`: the `opId` is already in `seenOps`. Nothing changes.
- `"pending"`: an insert whose parent (other than the root) is not in `nodes`
  yet, or a delete whose target is not in `nodes` yet. The op is pushed onto
  `pending` and retried later.
- `"applied"`: the op is recorded in `seenOps` and `opLog`, the clock advances
  to the op's Lamport value if that is higher, and the node is inserted or the
  target is tombstoned.

After every successful application, `_drainPending` rescans the pending list
and applies anything whose dependency has now arrived, repeating until a full
pass makes no progress. Ops that turn out to be already seen are dropped during
the scan. One quirk to know: an op delivered twice while it is still pending is
queued twice, because `seenOps` is only written when an op applies. The extra
copies are dropped on the first drain after it applies, but if the parent never
arrives, the copies sit in `pending` for good.

Unknown op types throw. There is no other validation.

## A full run, step by step

The scripted demo (`node bin/demo.mjs`) exercises the whole path. Its actual
output as of this writing:

1. Alice inserts `hello world` at position 0. Eleven insert ops, the first
   parented to the root, each next one chained to the previous. `broadcast`
   queues one copy per op for Bob and Carol. `deliverAll` applies them in
   queue order. All three peers read `hello world`.
2. Concurrent edits. Alice inserts ` brave` at position 5, Bob inserts ` cruel`
   at position 5, Carol appends `!`. The first characters of Alice's and Bob's
   strings are both children of the node for `o` (the visible node before
   position 5), and both were stamped with the same Lamport value, since the
   two peers' clocks had seen the same history. The site tiebreak decides:
   `bob` sorts before `alice` in descending order, so Bob's chain renders
   first. `deliverShuffled(7)` then delivers every queued op twice, in shuffled
   order, and all three peers still read `hello cruel brave world!`. The
   duplicates return `"duplicate"`; the out-of-order chain links wait in
   `pending` and drain as their parents land.
3. Partition. `net.partition("carol")` makes `broadcast` skip Carol as a
   recipient and drop anything she sends. Alice deletes the first five
   characters (`hello`), which Alice and Bob apply; Carol never sees those
   delete ops and keeps her text. Carol then appends ` (from carol)` locally.
   Her broadcast goes nowhere, but the ops are in her `opLog`. After
   `heal("carol")`, `syncAll` re-broadcasts every peer's full op log to every
   peer, shuffled delivery follows, and all three converge on
   ` cruel brave world! (from carol)`. Carol's offline edit survived because it
   was never dependent on the ops she missed.
4. Reversed delivery. A fresh peer applies the ops for `reordered` in reverse
   order and still ends with `reordered`, via the parent chain and the pending
   buffer.

## Sync and the network simulator

There is no sync protocol in the CRDT itself. Catching a peer up means giving
its `Document` every op it has missed, in any order, any number of times.
`Document.allOps()` returns the applied op log, and that is the payload.

`Network` simulates the hostile parts around that simple contract:

- `broadcast(author, ops)` queues one `{ to, op }` entry per op per other peer.
  If the author is partitioned, the broadcast is dropped entirely. Partitioned
  recipients are skipped. Nothing is queued for later on their behalf: recovery
  is `syncAll`'s job, not the queue's.
- `deliverAll()` applies the queue first in, first out.
- `deliverShuffled(seed)` duplicates the queue (every message twice), shuffles
  it with a seeded linear congruential generator, and applies it. The default
  seed is 42.
- `syncAll()` collects `allOps()` from every non-partitioned peer and queues
  the full set for every non-partitioned peer, including ops a peer authored or
  already applied. It is deliberately wasteful: correctness comes from
  duplicates being no-ops, so no peer needs to track what anyone else has.
- `partition(site)` and `heal(site)` only edit the partitioned set. A
  partitioned peer's `Document` keeps accepting local edits the whole time.
- `converged()` compares the peers' rendered strings for equality. That is the
  only check the simulator performs.

The web demo maps onto this directly. Append inserts at the end of the chosen
peer's document and broadcasts (queued, not delivered). The button labelled
Sync All calls `deliverShuffled` on the queue with a random seed; it does not
call `syncAll`, so it cannot recover ops that a partition dropped. Healing
Carol is the path that calls `syncAll`, then delivers shuffled. Chaos fires the
three concurrent edits from the scripted demo and delivers them shuffled
immediately. Reset rebuilds all three peers around a fresh `hello world`.

`server.js` serves files from the project root (path `/` maps to
`web/index.html`), rejects any path containing `..`, sets content types for
HTML, JS, and CSS only, and listens on `PORT` or 4181. It is interchangeable
with any static server that can serve the repo directory.

## State and snapshots

By default, nothing is stored anywhere. A `Document` lives in memory, and
closing the process or the page ends it.

`toJSON()` returns `{ site, lamport, nodes }`, where `nodes` is every node
except the root, tombstones included, with parent, value, and deleted flag
intact. `Document.fromJSON(data)` rebuilds `nodes` and `children` from that
(sibling arrays are re-sorted as they are rebuilt) and restores the clock, so a
restored document renders the same text and can keep accepting new local edits
at the right positions. The snapshot test covers exactly that: round-trip text,
plus an insert after restore.

What a snapshot does not restore: `seenOps`, `opLog`, and `pending` all come
back empty. Two consequences, both verified against the code:

- A restored document cannot catch anyone else up. Its `allOps()` is empty.
- Do not feed a restored document ops from before the snapshot. With
  `seenOps` empty, an old insert op applies again as if new, and re-inserting
  a node rebuilds it with `deleted: false`, which undoes a delete that the
  snapshot had recorded. A snapshot is a local save format, not a way to join
  or rejoin a sync group. A peer that needs to rejoin should be rebuilt from a
  full op log instead.

## How the tests establish correctness, and their limits

`npm test` runs 13 tests in `tests/crdt.test.mjs`, using only `node:test` and
`node:assert`.

Sequential editing (3 tests): insert, append, middle and start inserts, delete,
and `RangeError` on out-of-range insert and delete.

Replication (7 tests): a second replica applying the op log matches exactly;
duplicate delivery changes nothing; a delete delivered before its insert
returns `"pending"` and applies once the insert lands; reversed delivery of a
string rebuilds the string; concurrent inserts at the same position converge
under both delivery orders and to the same text in both; an insert concurrent
with a delete of the same region survives while the deleted text goes; snapshot
round-trip preserves text and tombstones.

Network simulation (3 tests): three peers converge under shuffled duplicate
delivery; a partitioned peer rejoins with its offline edit intact; and the
seeded property test.

The property test deserves a precise description, because it is the strongest
evidence here and it is easy to overread. A seeded generator (seed 1234) drives
60 steps across three peers that share the seed text `start` but never sync
during the loop: each step inserts one character from a small alphabet or, 35
percent of the time, deletes one character, and every op is collected. Three
fresh replicas then each receive all 60 ops shuffled (a different shuffle per
replica) and duplicated, and the test asserts the three replicas' texts are
equal to each other.

Limits of that test, stated plainly:

- It asserts replica-against-replica equality only. There is no oracle text and
  no check against what the three editing peers ended with, so it proves the
  replicas agree, not that the agreed text is the one a human would expect.
- The seed ops for `start` are never replayed to the fresh replicas. Ops
  anchored to seed characters therefore wait in `pending` forever, and only
  the ops anchored to the root or to other collected ops apply (in the seeded
  run, 18 of the 60). The replicas still agree, partly because they strand the
  same ops. The test shows order and duplication do not matter for the ops that
  land; it does not show every op landing.
- It is one fixed seed, 60 ops, three peers, single characters. Partitions and
  snapshots are covered only by the small hand-written cases, not by the
  randomized test.

The scripted demo is a second, weaker check: six PASS/FAIL assertions over one
fixed scenario, useful as a smoke test and as a readable trace of the flows
above.

## Extending it

- A new op type: add a producer method next to `insert` and `deleteRange` that
  stamps ops with `nodeId(this.tick(), this.site)`, then add a branch in
  `applyOp` and the matching readiness check in `_drainPending`. If the op
  depends on a node, it must be bufferable the same way inserts and deletes
  are, or out-of-order delivery will break it.
- A real transport: anything that can hand op objects to `applyOp` works,
  WebSocket, polling, files on a disk. Order and reliability do not matter.
  Catch-up for a new or returning peer is sending it someone's `allOps()`. The
  sender side of that is the part to build carefully, because `syncAll`'s
  send-everything-to-everyone approach is the first thing that stops scaling.
- A new interface: wrap a `Document` the way `Peer` does, render
  `doc.toString()` (or `visibleNodes()` if character positions matter), and
  turn local edits into `insert` and `deleteRange` calls, broadcasting the
  returned ops. The web demo's append-only editing is a UI choice, not a core
  limit: the core already supports inserts and deletes at any visible position.
- Richer documents: node `value` and the walk are the seams. Anything that
  changes what a node carries has to keep the two convergence inputs fixed, a
  parent that never changes and a sibling order that depends only on ids.

## Limitations

- No persistence beyond the JSON snapshot, with the rejoin caveat described
  above. No storage layer, no write-ahead log.
- No garbage collection. Tombstones stay in the tree and the op log keeps every
  op ever applied, so memory grows with total edits, not with document size.
- Full-log sync. `syncAll` sends every op to every peer, so catch-up cost grows
  with history length and peer count. There is no delta sync and no way to ask
  a peer what it is missing.
- Rendering and editing are linear or worse per call. `visibleNodes` walks the
  whole tree, and `insert`, `deleteRange`, `toString`, and `length` all pay
  for a walk. The walk is recursive, and typing at the end of a document builds
  a parent chain as deep as the document is long, so very long documents risk
  slow renders and, eventually, call stack depth. This is a teaching-sized
  implementation, not an editor core for large files.
- One character per node, no formatting, no undo, no presence, no cursors.
  Those were left out on purpose (see the README), but they are real absences.
- Ops are trusted. Any peer can send an op claiming any site or Lamport value,
  and `applyOp` will order it accordingly. Fine for a local demo, not fine for
  an open network.
- Site ids must not contain a colon, because sibling ordering parses ids by
  splitting on the first colon.

## Running it

Node 18 or newer, nothing to install.

```bash
sh demo.sh          # tests, then the scripted demo
npm test            # the 13 tests only
node bin/demo.mjs   # the scripted demo only
node server.js      # web demo at http://localhost:4181
```
