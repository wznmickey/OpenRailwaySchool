mod check;
mod osm;
mod server;
mod store;
mod tomlmerge;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};

use crate::store::Store;

#[derive(Parser)]
#[command(version, about = "Shanghai University Railway on a real map — data tools and web server")]
struct Cli {
    /// Project manifest listing the data layers
    #[arg(long, global = true, default_value = "railway.toml")]
    project: PathBuf,
    /// Allow writing read-only layers (framework maintainers)
    #[arg(long, global = true)]
    write_all: bool,
    /// Cache directory for downloaded OpenStreetMap layers
    #[arg(long, global = true, default_value = "cache")]
    cache: PathBuf,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Serve the web editor/viewer and the JSON API
    Serve {
        #[arg(long, default_value = "127.0.0.1:8080")]
        addr: SocketAddr,
        /// Directory with the web front end
        #[arg(long, default_value = "web")]
        web: PathBuf,
        /// Disable writing (viewer only)
        #[arg(long)]
        read_only: bool,
    },
    /// Validate all data files and cross references (exit code 1 on errors)
    Check {
        /// Treat warnings as errors
        #[arg(long)]
        strict: bool,
    },
    /// Download real metro / rail layers from OpenStreetMap (Overpass) into the cache
    OsmFetch {
        /// Region id (regions/<id>.toml)
        #[arg(long, default_value = "shanghai")]
        region: String,
        /// Layers to fetch (default: all)
        #[arg(long)]
        layer: Vec<String>,
    },
    /// Write entities from a JSON file `{ "<kind>": { "<id>": {…} } }` through the
    /// same format-preserving writer the editor uses (used by tools/import_rmp.py)
    Import {
        file: PathBuf,
        /// Layer for new entities (default: the manifest's default layer)
        #[arg(long)]
        layer: Option<String>,
        /// Only report what would change
        #[arg(long)]
        dry_run: bool,
    },
    /// Build a read-only static site (web + bundle.json + cached OSM layers),
    /// e.g. for GitHub Pages
    ExportStatic {
        #[arg(long, default_value = "dist")]
        out: PathBuf,
        #[arg(long, default_value = "web")]
        web: PathBuf,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let store = Store::open(&cli.project, cli.write_all)?;
    match cli.cmd {
        Cmd::Serve { addr, web, read_only } => {
            let b = store.load()?;
            for e in &b.load_errors {
                eprintln!("warning: {}: {}", e.path, e.message);
            }
            server::serve(
                server::AppState {
                    store,
                    cache_dir: cli.cache,
                    read_only,
                    write_lock: Default::default(),
                    osm_lock: Default::default(),
                },
                web,
                addr,
            )
            .await
        }
        Cmd::Check { strict } => {
            let b = store.load()?;
            let diags = check::check(&b);
            let (mut errors, mut warnings) = (0, 0);
            for d in &diags {
                let tag = match d.severity {
                    check::Severity::Error => {
                        errors += 1;
                        "error"
                    }
                    check::Severity::Warning => {
                        warnings += 1;
                        "warning"
                    }
                };
                println!("{tag}: {}: {}", d.path, d.message);
            }
            let counts: Vec<String> = b
                .entities
                .iter()
                .map(|(k, m)| format!("{} {k}", m.len()))
                .collect();
            println!("{} — {errors} error(s), {warnings} warning(s)", counts.join(", "));
            if errors > 0 || (strict && warnings > 0) {
                std::process::exit(1);
            }
            Ok(())
        }
        Cmd::OsmFetch { region, layer } => {
            let b = store.load()?;
            let Some(r) = b.entities.get("region").and_then(|m| m.get(&region)) else {
                bail!("no regions/{region}.toml");
            };
            let layers: Vec<String> = if layer.is_empty() {
                osm::LAYERS.iter().map(|s| s.to_string()).collect()
            } else {
                layer
            };
            for l in layers {
                osm::fetch(&region, r, &l, &cli.cache).await?;
            }
            Ok(())
        }
        Cmd::ExportStatic { out, web } => export_static(&store, &cli.cache, &web, &out),
        Cmd::Import { file, layer, dry_run } => {
            let text = std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
            let v: serde_json::Value = serde_json::from_str(&text)?;
            let obj = v.as_object().context("expected a JSON object keyed by kind")?;
            let (mut created, mut changed, mut same) = (0, 0, 0);
            for (kind_name, ents) in obj {
                let kind = store::kind(kind_name)?;
                let ents = ents.as_object().context("expected { id: entity }")?;
                for (id, data) in ents {
                    let data = data.as_object().with_context(|| format!("{kind_name} {id}: not an object"))?;
                    let r = store.write_entity(kind, id, data, dry_run, layer.as_deref()).with_context(|| format!("{kind_name} {id}"))?;
                    match (r.created, r.changed) {
                        (true, _) => created += 1,
                        (false, true) => changed += 1,
                        _ => same += 1,
                    }
                    if r.changed {
                        println!("{} {}", if r.created { "create" } else { "update" }, r.path);
                    }
                }
            }
            println!("{created} created, {changed} updated, {same} unchanged{}", if dry_run { " (dry run)" } else { "" });
            Ok(())
        }
    }
}

fn export_static(store: &Store, cache: &Path, web: &Path, out: &Path) -> Result<()> {
    let b = store.load()?;
    let diags = check::check(&b);
    copy_dir(web, out).with_context(|| format!("copying {}", web.display()))?;
    let mut v = serde_json::to_value(&b)?;
    v["diagnostics"] = serde_json::to_value(diags)?;
    v["static"] = true.into();
    std::fs::write(out.join("bundle.json"), serde_json::to_vec(&v)?)?;
    // Raw TOML files so the viewer can show/link them.
    for f in store.all_files(None)? {
        let dst = out.join("data").join(&f);
        std::fs::create_dir_all(dst.parent().unwrap())?;
        std::fs::copy(store.root.join(&f), dst)?;
    }
    let mut n = 0;
    if let Some(regions) = b.entities.get("region") {
        for region in regions.keys() {
            for layer in osm::LAYERS {
                let src = osm::cache_path(cache, region, layer);
                if src.is_file() {
                    let dst = out.join("osm").join(format!("{region}-{layer}.json"));
                    std::fs::create_dir_all(dst.parent().unwrap())?;
                    std::fs::copy(&src, &dst)?;
                    n += 1;
                }
            }
        }
    }
    println!("static site written to {} ({n} OSM layer(s) included)", out.display());
    Ok(())
}

fn copy_dir(src: &Path, dst: &Path) -> Result<()> {
    for entry in walkdir::WalkDir::new(src) {
        let entry = entry?;
        let rel = entry.path().strip_prefix(src)?;
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            std::fs::create_dir_all(&target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}
