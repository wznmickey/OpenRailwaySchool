# NixOS: `nix-shell` provides the C linker cargo's build scripts need;
# cargo/rustc come from your profile (or add pkgs.cargo pkgs.rustc here).
{ pkgs ? import <nixpkgs> { } }:
pkgs.mkShell { }
