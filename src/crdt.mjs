// converge: a replicated growable array (RGA) text CRDT, from scratch.
// No dependencies. The same module runs in Node and in the browser demo.
//
// Model
// -----
// Every character is a node in an insertion tree. The root is a virtual
// node. Inserting text after a visible position makes the new characters
// children of the node at that position (or of the root at position 0).
// The document order is a depth-first walk of that tree, with siblings
// sorted by (lamport clock descending, site id descending). Because the
// walk depends only on the SET of nodes, not on the order they arrived,
// every replica that has seen the same nodes renders the same text,
// even if concurrent inserts arrived in different orders.
//
// Deletes are tombstones: the node stays in the tree so later inserts
// anchored to it keep their place, but its character is hidden. A delete
// that arrives before its insert is buffered, as is an insert whose
// parent has not arrived yet. Re-delivering an op is a no-op, so the
// network may duplicate, delay, or reorder messages freely.

export const ROOT_ID = "0:root";

function nodeId(lamport, site) {
  return `${lamport}:${site}`;
}

// Compare two node ids for sibling order. Higher lamport first, then
// higher site id first, so the order is total and deterministic.
export function compareNodeIds(a, b) {
  const [la, sa] = a.split(":");
  const [lb, sb] = b.split(":");
  if (Number(la) !== Number(lb)) return Number(lb) - Number(la);
  if (sa === sb) return 0;
  return sa > sb ? -1 : 1;
}

export class Document {
  constructor(site) {
    this.site = site;
    this.lamport = 0;
    this.nodes = new Map();
    this.nodes.set(ROOT_ID, {
      id: ROOT_ID, lamport: 0, site: "root", parent: null, value: "", deleted: false,
    });
    this.children = new Map();
    this.children.set(ROOT_ID, []);
    this.seenOps = new Set();
    this.pending = [];
    this.opLog = [];
  }

  // Next Lamport timestamp for a local op.
  tick() {
    this.lamport += 1;
    return this.lamport;
  }

  _addChild(parentId, childId) {
    if (!this.children.has(parentId)) this.children.set(parentId, []);
    const list = this.children.get(parentId);
    if (!list.includes(childId)) list.push(childId);
    list.sort(compareNodeIds);
  }

  _insertNode(op) {
    const node = {
      id: op.nodeId, lamport: op.lamport, site: op.site,
      parent: op.parent, value: op.value, deleted: false,
    };
    this.nodes.set(node.id, node);
    this._addChild(op.parent, node.id);
  }

  // Visible nodes in document order (tombstones skipped, but their
  // children are still walked, so text anchored to a deleted node
  // keeps its position).
  visibleNodes() {
    const out = [];
    const walk = (parentId) => {
      for (const childId of this.children.get(parentId) || []) {
        const node = this.nodes.get(childId);
        if (!node) continue;
        if (!node.deleted) out.push(node);
        walk(childId);
      }
    };
    walk(ROOT_ID);
    return out;
  }

  toString() {
    return this.visibleNodes().map((n) => n.value).join("");
  }

  get length() {
    return this.visibleNodes().length;
  }

  // Apply one op. Returns "applied", "duplicate", or "pending".
  // Pending ops are retried automatically whenever a new node lands.
  applyOp(op) {
    if (this.seenOps.has(op.opId)) return "duplicate";
    if (op.type === "insert") {
      if (op.parent !== ROOT_ID && !this.nodes.has(op.parent)) {
        this.pending.push(op);
        return "pending";
      }
    } else if (op.type === "delete") {
      if (!this.nodes.has(op.target)) {
        this.pending.push(op);
        return "pending";
      }
    } else {
      throw new Error(`unknown op type: ${op.type}`);
    }
    this.seenOps.add(op.opId);
    this.opLog.push(op);
    this.lamport = Math.max(this.lamport, op.lamport);
    if (op.type === "insert") this._insertNode(op);
    else this.nodes.get(op.target).deleted = true;
    this._drainPending();
    return "applied";
  }

  _drainPending() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const still = [];
      for (const op of this.pending) {
        const ready = op.type === "insert"
          ? (op.parent === ROOT_ID || this.nodes.has(op.parent))
          : this.nodes.has(op.target);
        if (ready && !this.seenOps.has(op.opId)) {
          this.seenOps.add(op.opId);
          this.opLog.push(op);
          this.lamport = Math.max(this.lamport, op.lamport);
          if (op.type === "insert") this._insertNode(op);
          else this.nodes.get(op.target).deleted = true;
          progressed = true;
        } else if (!this.seenOps.has(op.opId)) {
          still.push(op);
        }
      }
      this.pending = still;
    }
  }

  // Insert text at a visible position. Returns the ops to broadcast.
  insert(pos, text) {
    const visible = this.visibleNodes();
    if (!Number.isInteger(pos) || pos < 0 || pos > visible.length) {
      throw new RangeError(`insert position ${pos} out of range for length ${visible.length}`);
    }
    let parent = pos === 0 ? ROOT_ID : visible[pos - 1].id;
    const ops = [];
    for (const ch of text) {
      const lamport = this.tick();
      const op = {
        type: "insert", opId: nodeId(lamport, this.site),
        nodeId: nodeId(lamport, this.site), lamport, site: this.site,
        parent, value: ch,
      };
      parent = op.nodeId;
      ops.push(op);
      this.applyOp(op);
    }
    return ops;
  }

  // Delete a visible range. Returns the ops to broadcast.
  deleteRange(pos, count) {
    const visible = this.visibleNodes();
    if (!Number.isInteger(pos) || !Number.isInteger(count) || pos < 0 || count < 0 || pos + count > visible.length) {
      throw new RangeError(`delete range ${pos}..${pos + count} out of range for length ${visible.length}`);
    }
    const ops = [];
    for (const node of visible.slice(pos, pos + count)) {
      const lamport = this.tick();
      const op = {
        type: "delete", opId: nodeId(lamport, this.site),
        lamport, site: this.site, target: node.id,
      };
      ops.push(op);
      this.applyOp(op);
    }
    return ops;
  }

  // All ops this replica has applied, in application order. A new
  // replica can rebuild the document by applying them in any order.
  allOps() {
    return [...this.opLog];
  }

  toJSON() {
    return {
      site: this.site, lamport: this.lamport,
      nodes: [...this.nodes.values()].filter((n) => n.id !== ROOT_ID),
    };
  }

  static fromJSON(data) {
    const doc = new Document(data.site);
    doc.lamport = data.lamport;
    for (const n of data.nodes) {
      doc.nodes.set(n.id, { ...n });
      doc._addChild(n.parent, n.id);
    }
    return doc;
  }
}
