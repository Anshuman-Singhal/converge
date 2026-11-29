import { Peer, Network } from "/src/network.mjs";

let peers;
let net;
let partitioned = false;
const logEl = document.getElementById("log");
const statusEl = document.getElementById("status");
const peersEl = document.getElementById("peers");

function log(msg) {
  logEl.textContent += msg + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

function render() {
  peersEl.innerHTML = "";
  const names = ["Alice", "Bob", "Carol"];
  peers.forEach((peer, i) => {
    const div = document.createElement("div");
    div.className = "peer" + (partitioned && i === 2 ? " partitioned" : "");
    div.innerHTML = `<h2>${names[i]}${partitioned && i === 2 ? " (partitioned)" : ""}</h2><div class="doc"></div>`;
    div.querySelector(".doc").textContent = peer.text || "(empty)";
    peersEl.appendChild(div);
  });
  const ok = net.converged();
  statusEl.textContent = ok ? "Converged: all peers agree" : "Diverged: peers disagree (sync to fix)";
  statusEl.className = ok ? "ok" : "bad";
}

function reset() {
  peers = [new Peer("alice"), new Peer("bob"), new Peer("carol")];
  net = new Network(peers);
  partitioned = false;
  logEl.textContent = "";
  const ops = peers[0].doc.insert(0, "hello world");
  net.broadcast(peers[0], ops);
  net.deliverAll();
  log("Shared start: every peer has 'hello world'.");
  render();
}

document.getElementById("appendBtn").onclick = () => {
  const peer = peers[Number(document.getElementById("peerSel").value)];
  const text = document.getElementById("textIn").value;
  if (!text) return;
  const ops = peer.doc.insert(peer.text.length, text);
  net.broadcast(peer, ops);
  log(`${peer.site} appended "${text}" locally (queued, not yet delivered).`);
  document.getElementById("textIn").value = "";
  render();
};

document.getElementById("syncBtn").onclick = () => {
  net.deliverShuffled(Math.floor(Math.random() * 1000));
  log("Sync: queued ops delivered shuffled and duplicated. Duplicates are no-ops.");
  render();
};

document.getElementById("chaosBtn").onclick = () => {
  net.broadcast(peers[0], peers[0].doc.insert(5, " brave"));
  net.broadcast(peers[1], peers[1].doc.insert(5, " cruel"));
  net.broadcast(peers[2], peers[2].doc.insert(peers[2].text.length, "!"));
  log("Chaos: three concurrent edits at overlapping positions, then shuffled duplicate sync.");
  net.deliverShuffled(Math.floor(Math.random() * 1000));
  render();
};

document.getElementById("partitionBtn").onclick = () => {
  if (!partitioned) {
    net.partition("carol");
    partitioned = true;
    document.getElementById("partitionBtn").textContent = "Heal Carol";
    log("Carol partitioned: her peers stop receiving her ops. Edit her, then heal to merge.");
  } else {
    net.heal("carol");
    partitioned = false;
    document.getElementById("partitionBtn").textContent = "Partition Carol";
    net.syncAll();
    net.deliverShuffled(Math.floor(Math.random() * 1000));
    log("Carol healed: full op logs re-broadcast, all peers converge with her edits intact.");
  }
  render();
};

document.getElementById("resetBtn").onclick = reset;
reset();
