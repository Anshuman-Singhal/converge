// Scripted converge demo: three peers, concurrent edits, a partition,
// a heal, and shuffled duplicate delivery. Ends with PASS/FAIL checks
// so the output is a proof, not just a printout.
import { Peer, Network } from "../src/network.mjs";

function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) process.exitCode = 1;
}

const alice = new Peer("alice");
const bob = new Peer("bob");
const carol = new Peer("carol");
const net = new Network([alice, bob, carol]);

console.log("== 1. Shared starting text ==");
net.broadcast(alice, alice.doc.insert(0, "hello world"));
net.deliverAll();
console.log(`   all peers: "${alice.text}"`);
check("starting text replicated", net.converged(), alice.text);

console.log("== 2. Concurrent inserts at the same position ==");
net.broadcast(alice, alice.doc.insert(5, " brave"));
net.broadcast(bob, bob.doc.insert(5, " cruel"));
net.broadcast(carol, carol.doc.insert(11, "!"));
net.deliverShuffled(7);
console.log(`   alice: "${alice.text}"`);
console.log(`   bob:   "${bob.text}"`);
console.log(`   carol: "${carol.text}"`);
check("concurrent inserts converge", net.converged(), alice.text);

console.log("== 3. Partition: carol edits alone, then heals ==");
net.partition("carol");
net.broadcast(alice, alice.doc.deleteRange(0, 5));
net.deliverAll();
console.log(`   alice/bob (carol cut off): "${alice.text}" vs carol: "${carol.text}"`);
check("partitioned peer diverges, as expected", alice.text !== carol.text);
net.broadcast(carol, carol.doc.insert(carol.text.length, " (from carol)"));
net.heal("carol");
net.syncAll();
net.deliverShuffled(99);
console.log(`   after heal: "${alice.text}"`);
check("healed peers converge", net.converged(), alice.text);
check("carol's partitioned edit survived the heal", alice.text.includes("from carol"));

console.log("== 4. Out-of-order string insert ==");
const dave = new Peer("dave");
const ops = dave.doc.insert(0, "reordered");
const eve = new Peer("eve");
for (const op of [...ops].reverse()) eve.doc.applyOp(op);
check("reversed delivery still builds the string", eve.text === "reordered", eve.text);

console.log(net.converged() && process.exitCode !== 1 ? "\nAll checks passed." : "\nSome checks failed.");
