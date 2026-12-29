import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Document } from "../src/crdt.mjs";
import { Peer, Network } from "../src/network.mjs";

describe("sequential editing", () => {
  it("inserts, appends, and deletes in order", () => {
    const doc = new Document("a");
    doc.insert(0, "hello");
    doc.insert(5, " world");
    assert.equal(doc.toString(), "hello world");
    doc.deleteRange(5, 6);
    assert.equal(doc.toString(), "hello");
  });

  it("inserts in the middle and at the start", () => {
    const doc = new Document("a");
    doc.insert(0, "ac");
    doc.insert(1, "b");
    assert.equal(doc.toString(), "abc");
  });

  it("rejects out-of-range positions", () => {
    const doc = new Document("a");
    assert.throws(() => doc.insert(1, "x"), RangeError);
    assert.throws(() => doc.deleteRange(0, 1), RangeError);
  });
});

describe("replication", () => {
  it("a second replica applying the op log matches exactly", () => {
    const a = new Document("a");
    const ops = [...a.insert(0, "hello"), ...a.insert(5, "!")];
    const b = new Document("b");
    for (const op of ops) b.applyOp(op);
    assert.equal(b.toString(), "hello!");
  });

  it("duplicate delivery is a no-op", () => {
    const a = new Document("a");
    const ops = a.insert(0, "abc");
    const b = new Document("b");
    for (const op of [...ops, ...ops]) b.applyOp(op);
    assert.equal(b.toString(), "abc");
    assert.equal(b.visibleNodes().length, 3);
  });

  it("a delete arriving before its insert is buffered, then applies", () => {
    const a = new Document("a");
    const ins = a.insert(0, "x");
    const del = a.deleteRange(0, 1);
    const b = new Document("b");
    assert.equal(b.applyOp(del[0]), "pending");
    b.applyOp(ins[0]);
    assert.equal(b.toString(), "");
    assert.equal(b.pending.length, 0);
  });

  it("reversed delivery of a string still builds the string", () => {
    const a = new Document("a");
    const ops = a.insert(0, "reordered");
    const b = new Document("b");
    for (const op of [...ops].reverse()) b.applyOp(op);
    assert.equal(b.toString(), "reordered");
  });

  it("concurrent inserts at the same position converge regardless of delivery order", () => {
    const mk = () => {
      const a = new Document("a");
      const b = new Document("b");
      const seed = a.insert(0, "AB");
      for (const op of seed) b.applyOp(op);
      const opA = a.insert(1, "X");
      const opB = b.insert(1, "Y");
      return { a, b, opA, opB };
    };
    const fwd = mk();
    for (const op of fwd.opB) fwd.a.applyOp(op);
    for (const op of fwd.opA) fwd.b.applyOp(op);
    const rev = mk();
    for (const op of rev.opA) rev.b.applyOp(op);
    for (const op of rev.opB) rev.a.applyOp(op);
    assert.equal(fwd.a.toString(), fwd.b.toString());
    assert.equal(rev.a.toString(), rev.b.toString());
    assert.equal(fwd.a.toString(), rev.a.toString());
    assert.equal(fwd.a.toString().length, 4);
  });

  it("a delete concurrent with an insert of the same region keeps the insert", () => {
    const a = new Document("a");
    const b = new Document("b");
    const seed = a.insert(0, "hello");
    for (const op of seed) b.applyOp(op);
    const del = a.deleteRange(0, 5);
    const ins = b.insert(5, "!");
    for (const op of del) b.applyOp(op);
    for (const op of ins) a.applyOp(op);
    assert.equal(a.toString(), b.toString());
    assert.equal(a.toString(), "!");
  });

  it("snapshot round-trip preserves text and tombstones", () => {
    const a = new Document("a");
    a.insert(0, "hello");
    a.deleteRange(0, 1);
    const b = Document.fromJSON(a.toJSON());
    assert.equal(b.toString(), "ello");
    b.insert(4, "!");
    assert.equal(b.toString(), "ello!");
  });
});

describe("network simulation", () => {
  it("three peers converge under shuffled duplicate delivery", () => {
    const peers = [new Peer("a"), new Peer("b"), new Peer("c")];
    const net = new Network(peers);
    net.broadcast(peers[0], peers[0].doc.insert(0, "base"));
    net.deliverAll();
    net.broadcast(peers[0], peers[0].doc.insert(4, "1"));
    net.broadcast(peers[1], peers[1].doc.insert(0, "2"));
    net.broadcast(peers[2], peers[2].doc.deleteRange(0, 1));
    net.deliverShuffled(5);
    assert.ok(net.converged());
  });

  it("a partitioned peer rejoins with its edits intact", () => {
    const peers = [new Peer("a"), new Peer("b")];
    const net = new Network(peers);
    net.broadcast(peers[0], peers[0].doc.insert(0, "shared"));
    net.deliverAll();
    net.partition("b");
    net.broadcast(peers[1], peers[1].doc.insert(6, " offline"));
    net.heal("b");
    net.syncAll();
    net.deliverAll();
    assert.ok(net.converged());
    assert.ok(peers[0].text.includes("offline"));
  });

  it("randomized concurrent editing converges (seeded property test)", () => {
    const rand = (() => {
      let s = 1234;
      return () => {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        return s / 0x7fffffff;
      };
    })();
    const alphabet = "abcdef ";
    const peers = [new Peer("a"), new Peer("b"), new Peer("c")];
    const net = new Network(peers);
    const allOps = [];
    net.broadcast(peers[0], peers[0].doc.insert(0, "start"));
    net.deliverAll();
    for (let step = 0; step < 60; step++) {
      const peer = peers[Math.floor(rand() * peers.length)];
      const text = peer.text;
      if (text.length > 0 && rand() < 0.35) {
        const pos = Math.floor(rand() * text.length);
        allOps.push(...peer.doc.deleteRange(pos, 1));
      } else {
        const pos = Math.floor(rand() * (text.length + 1));
        const ch = alphabet[Math.floor(rand() * alphabet.length)];
        allOps.push(...peer.doc.insert(pos, ch));
      }
    }
    const replicas = [new Document("r1"), new Document("r2"), new Document("r3")];
    for (const replica of replicas) {
      const shuffled = [...allOps];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const op of [...shuffled, ...shuffled]) replica.applyOp(op);
    }
    assert.equal(replicas[0].toString(), replicas[1].toString());
    assert.equal(replicas[1].toString(), replicas[2].toString());
    void net;
  });
});

it("negative or fractional delete counts do not delete by slice wraparound", () => {
  const doc = new Document("a");
  doc.insert(0, "hello");
  assert.throws(() => doc.deleteRange(0, -1), RangeError);
  assert.throws(() => doc.deleteRange(0, 1.5), RangeError);
  assert.throws(() => doc.insert(1.5, "x"), RangeError);
  assert.equal(doc.toString(), "hello");
});
