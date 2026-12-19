#!/bin/sh
# Rebuilds src/engine/rbelote.wasm, the belote rules engine, from the rbelote repository
# (crate rbelote-wasm). The module is committed, so this is only needed when the rules change.
#
#   RBELOTE_DIR=../rbelote npm run build:engine
#
# Needs a Rust toolchain with the WASI target: rustup target add wasm32-wasip1
set -eu
cd "$(dirname "$0")/.."
RBELOTE_DIR="${RBELOTE_DIR:-../rbelote}"
cargo build --manifest-path "$RBELOTE_DIR/Cargo.toml" -p rbelote-wasm --release --target wasm32-wasip1 \
	--config 'profile.release.opt-level="s"' \
	--config 'profile.release.lto=true' \
	--config 'profile.release.panic="abort"' \
	--config 'profile.release.strip=true'
cp "$RBELOTE_DIR/target/wasm32-wasip1/release/rbelote_wasm.wasm" src/engine/rbelote.wasm
ls -l src/engine/rbelote.wasm
