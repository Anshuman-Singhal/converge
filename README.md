# converge

A collaborative text engine built from scratch: three peers edit the same document concurrently, over an unreliable network, and always end up with the same text. No dependencies, no API keys, no server state. The interesting part is not the editor UI. It is the convergence proof underneath it: reordering, duplication, and partitions cannot break it.

For the full internals (data model, op formats, the ordering rule, a step-by-step run, what the tests do and do not prove, and the known limits), see [ARCHITECTURE.md](ARCHITECTURE.md).

## What it does

- **A real CRDT, not a last-write-wins hack.** The core is a replicated growable array (RGA) in `src/crdt.mjs`. Every character is a node in an insertion tree. Document order is a depth-first walk of that tree, with siblings sorted by Lamport clock and site id. Because the order depends only on the set of nodes, never on arrival order, replicas that have seen the same ops render identical text.
- **Concurrent edits converge.** Two peers inserting at the same position, or one deleting a region while another types inside it, resolve deterministically with no coordination and no lost edits.
- **The network is allowed to misbehave.** Ops arriving out of order are buffered until their parent arrives. A delete arriving before its insert waits, then applies. Duplicate delivery is a no-op. A partitioned peer keeps editing offline and merges cleanly when it heals, with its offline edits intact.
- **Three ways to see it work.** A scripted CLI demo with PASS/FAIL checks (`bin/demo.mjs`), a 13-test suite including a seeded randomized property test that shuffles 60 concurrent ops to three fresh replicas and asserts identical text, and an interactive web demo with three peer panes, a partition button, and a chaos button.

## Run it (under 5 minutes)

Requirements: Node 18 or newer. Nothing to install.

```bash
sh demo.sh
```

That runs the tests and the scripted demo. For the interactive demo:

```bash
node server.js
```

Then open http://localhost:4181. Try this: append text to Carol, do not sync, and watch her diverge. Hit Sync All and watch her converge. Then partition Carol, edit her alone, heal her, and watch her offline edit survive the merge. The Chaos button fires three concurrent edits at overlapping positions and syncs them shuffled and duplicated.

Other commands:

```bash
npm test        # 13 tests, including the randomized convergence property test
node bin/demo.mjs
```

## How it works

- **Insertion tree.** Inserting after a visible position makes the new characters children of the node at that position (or of the root at position 0). Typing a string chains each character to the previous one, so reversed delivery still rebuilds the string once parents arrive.
- **Deterministic sibling order.** Siblings sort by Lamport timestamp descending, then site id descending. Two replicas holding the same nodes walk the same tree and produce the same text, whatever order the nodes arrived in.
- **Tombstone deletes.** Deleting a character hides it but keeps the node, so text anchored to it keeps its position and a late delete of an already deleted node is harmless.
- **Op log as the sync protocol.** A replica syncs by re-broadcasting its op log. There is no central server, no vector clock negotiation, and no conflict resolution step, because the data structure has no conflicts left to resolve.
- **What it deliberately does not do.** No undo, no rich text, no presence cursors, no persistence beyond JSON snapshots (`Document.toJSON` / `Document.fromJSON`). Those are product features on top of this core, and adding them would obscure the one property this project exists to prove.

## Tech stack

Node.js (ES modules, zero dependencies), `node:test` for tests, plain HTML and CSS for the web demo. The browser demo imports the exact same `src/crdt.mjs` module the tests exercise, so the thing you click is the thing that is tested.

## Project structure

```
converge/
  ARCHITECTURE.md    # deep dive: data model, convergence argument, limits
  src/crdt.mjs       # the RGA document: nodes, ops, buffering, snapshots
  src/network.mjs    # unreliable-network simulator: partitions, shuffle, duplication
  bin/demo.mjs       # scripted demo with PASS/FAIL checks
  tests/crdt.test.mjs
  web/               # interactive three-peer demo
  server.js          # zero-dependency static server for the web demo
```

## What a recruiter should notice

This is the data structure underneath Google Docs, Figma multiplayer, and every offline-first app, built by hand instead of imported. The design choice that matters is making convergence a property of the data structure rather than a procedure the network must follow: once ordering depends only on the node set, an unreliable network becomes something the system tolerates by construction, not a case to handle. The seeded property test is the evidence, not a claim. And the partition story is the one that matters for forward deployed work: customers edit offline, networks drop, and the system still has to merge without losing their work or asking a human to resolve it.
