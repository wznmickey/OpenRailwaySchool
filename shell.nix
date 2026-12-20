# NixOS dev shell: C linker for cargo build scripts, lld for the wasm32
# build (web editor engine). cargo/rustc come from your profile.
{ pkgs ? import <nixpkgs> { } }:
pkgs.mkShell { packages = [ pkgs.lld ]; }
