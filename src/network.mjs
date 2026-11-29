// A tiny unreliable-network simulator for converge demos and tests.
// Peers hold Documents. Broadcast puts ops in a queue instead of
// delivering them instantly. The demo can shuffle the queue (reordering),
// deliver ops twice (duplication), or hold one peer's traffic while a
// partition is up, then flush it. Convergence must survive all of it.

import { Document } from "./crdt.mjs";

export class Peer {
  constructor(site) {
    this.site = site;
    this.doc = new Document(site);
  }

  get text() {
    return this.doc.toString();
  }
}

export class Network {
  constructor(peers) {
    this.peers = peers;
    this.queue = [];
    this.partitioned = new Set();
  }

  partition(site) {
    this.partitioned.add(site);
  }

  heal(site) {
    this.partitioned.delete(site);
  }

  // Queue ops for every peer except the author, skipping peers that
  // are currently partitioned off. Partitioned peers simply never get
  // the message until the partition heals and the sender re-broadcasts
  // (in the demo, syncAll re-broadcasts the full op log).
  broadcast(author, ops) {
    if (this.partitioned.has(author.site)) return;
    for (const peer of this.peers) {
      if (peer === author) continue;
      if (this.partitioned.has(peer.site)) continue;
      for (const op of ops) this.queue.push({ to: peer.site, op });
    }
  }

  // Re-broadcast every op every peer has seen, so a healed peer catches
  // up on everything it missed. Duplicate delivery is harmless.
  syncAll() {
    const all = [];
    for (const peer of this.peers) {
      if (!this.partitioned.has(peer.site)) all.push(...peer.doc.allOps());
    }
    for (const peer of this.peers) {
      if (this.partitioned.has(peer.site)) continue;
      for (const op of all) this.queue.push({ to: peer.site, op });
    }
  }

  // Deliver queued messages in queue order.
  deliverAll() {
    while (this.queue.length > 0) {
      const { to, op } = this.queue.shift();
      this.peers.find((p) => p.site === to).doc.applyOp(op);
    }
  }

  // Deliver in shuffled order, with each message duplicated once, to
  // prove convergence does not depend on delivery order or uniqueness.
  deliverShuffled(seed = 42) {
    let s = seed;
    const rand = () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    const msgs = [...this.queue, ...this.queue];
    this.queue = [];
    for (let i = msgs.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [msgs[i], msgs[j]] = [msgs[j], msgs[i]];
    }
    for (const { to, op } of msgs) {
      this.peers.find((p) => p.site === to).doc.applyOp(op);
    }
  }

  converged() {
    const texts = this.peers.map((p) => p.text);
    return texts.every((t) => t === texts[0]);
  }
}
