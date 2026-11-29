#!/bin/sh
set -e
cd "$(dirname "$0")"
echo "== tests =="
npm test
echo ""
echo "== scripted demo =="
node bin/demo.mjs
echo ""
echo "Web demo: run 'node server.js', then open http://localhost:4181"
