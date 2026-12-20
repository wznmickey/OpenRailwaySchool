//! On-disk data store: one TOML file per entity, organised in *layers*.
//!
//! The project manifest (`railway.toml`) lists the layers, e.g.
//!
//! ```toml
//! [[layers]]
//! id = "base"          # framework: region, real Shanghai Metro (read-only by default)
//! path = "base"
//! writable = false
//!
//! [[layers]]
//! id = "community"     # community-created lines/stations (git submodule)
//! path = "community"
//! writable = true
//! default = true       # new entities are created here
//! ```
//!
//! Every layer has the same structure:
//!
//! ```text
//! <layer>/
//!   regions/<region>.toml
//!   orgs/<org>.toml
//!   networks/<network>.toml
//!   train-types/<slug>.toml
//!   stations/<area>/<slug>.toml     id = "<area>/<slug>"
//!   lines/<network>/<slug>.toml     id = "<network>/<slug>"
//! ```
//!
//! The id of an entity *is* its path inside a layer, so two contributors can
//! only collide by creating the very same file, which git reports as a real
//! conflict. An id may exist in only one layer.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Map, Value as J};
use toml_edit::DocumentMut;

use crate::tomlmerge;

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Kind {
    pub name: &'static str,
    pub dir: &'static str,
    /// Number of `/`-separated segments in an id.
    pub depth: usize,
}

pub const KINDS: &[Kind] = &[
    Kind { name: "region", dir: "regions", depth: 1 },
    Kind { name: "org", dir: "orgs", depth: 1 },
    Kind { name: "network", dir: "networks", depth: 1 },
    Kind { name: "train-type", dir: "train-types", depth: 1 },
    Kind { name: "station", dir: "stations", depth: 2 },
    Kind { name: "line", dir: "lines", depth: 2 },
];

pub fn kind(name: &str) -> Result<&'static Kind> {
    KINDS
        .iter()
        .find(|k| k.name == name)
        .ok_or_else(|| anyhow!("unknown entity kind `{name}`"))
}

/// Ids are lowercase ASCII slugs: `[a-z0-9][a-z0-9-]*` per segment.
pub fn validate_id(kind: &Kind, id: &str) -> Result<()> {
    let segs: Vec<&str> = id.split('/').collect();
    if segs.len() != kind.depth {
        bail!(
            "{} id `{id}` must have {} segment(s) separated by `/`",
            kind.name,
            kind.depth
        );
    }
    for s in segs {
        let ok = !s.is_empty()
            && s.len() <= 64
            && s.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok {
            bail!("id segment `{s}` must match [a-z0-9][a-z0-9-]* (lowercase pinyin/ascii)");
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct Layer {
    pub id: String,
    /// Path relative to the project root ("" = the root itself).
    pub path: String,
    #[serde(skip)]
    pub root: PathBuf,
    pub writable: bool,
    pub default: bool,
    pub name: J,
}

#[derive(Debug, Clone)]
pub struct Store {
    /// Directory containing the manifest.
    pub root: PathBuf,
    pub manifest: J,
    pub layers: Vec<Layer>,
}

#[derive(Debug, Serialize)]
pub struct Bundle {
    pub schema: u32,
    pub project: J,
    pub kinds: &'static [Kind],
    pub layers: Vec<Layer>,
    /// kind → id → entity
    pub entities: BTreeMap<&'static str, BTreeMap<String, J>>,
    /// kind → id → layer id
    pub origins: BTreeMap<&'static str, BTreeMap<String, String>>,
    /// Files that failed to parse; they are reported, not fatal.
    pub load_errors: Vec<LoadError>,
}

impl Bundle {
    /// Project-relative path of an entity (falls back to the default layer).
    pub fn path_of(&self, kind: &Kind, id: &str) -> String {
        let layer = self
            .origins
            .get(kind.name)
            .and_then(|m| m.get(id))
            .and_then(|l| self.layers.iter().find(|x| &x.id == l))
            .or_else(|| self.layers.iter().find(|l| l.default))
            .or(self.layers.last());
        match layer {
            Some(l) => Store::rel_path(l, kind, id),
            None => format!("{}/{}.toml", kind.dir, id),
        }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct LoadError {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct WriteResult {
    pub path: String,
    pub layer: String,
    pub old: Option<String>,
    pub new: String,
    pub changed: bool,
    pub created: bool,
    pub written: bool,
}

fn read_toml_json(path: &Path) -> Result<J> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let doc: DocumentMut = text.parse().with_context(|| format!("parsing {}", path.display()))?;
    Ok(tomlmerge::document_to_json(&doc))
}

impl Store {
    /// Open a project from its manifest. Layers marked `writable = false`
    /// become writable with `write_all` (framework maintainers).
    pub fn open(manifest_path: &Path, write_all: bool) -> Result<Self> {
        if !manifest_path.is_file() {
            bail!(
                "{} not found — run from the project root or pass --project",
                manifest_path.display()
            );
        }
        let manifest = read_toml_json(manifest_path)?;
        let root = manifest_path
            .parent()
            .map(Path::to_path_buf)
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| PathBuf::from("."));
        let mut layers = Vec::new();
        for l in manifest.get("layers").and_then(J::as_array).into_iter().flatten() {
            let id = l.get("id").and_then(J::as_str).context("layer without id")?.to_string();
            let path = l.get("path").and_then(J::as_str).unwrap_or(&id).trim_matches('/').to_string();
            if Path::new(&path).components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
                bail!("layer `{id}`: path must be relative without `..`");
            }
            layers.push(Layer {
                root: root.join(&path),
                writable: write_all || l.get("writable").and_then(J::as_bool).unwrap_or(true),
                default: l.get("default").and_then(J::as_bool).unwrap_or(false),
                name: l.get("name").cloned().unwrap_or(J::Null),
                id,
                path,
            });
        }
        if layers.is_empty() {
            // Single-layer project: data lives next to the manifest.
            layers.push(Layer {
                id: "data".into(),
                path: String::new(),
                root: root.clone(),
                writable: true,
                default: true,
                name: J::Null,
            });
        }
        if !layers.iter().any(|l| l.default) {
            if let Some(l) = layers.iter_mut().rev().find(|l| l.writable) {
                l.default = true;
            }
        }
        Ok(Self { root, manifest, layers })
    }

    pub fn rel_path(layer: &Layer, kind: &Kind, id: &str) -> String {
        if layer.path.is_empty() {
            format!("{}/{}.toml", kind.dir, id)
        } else {
            format!("{}/{}/{}.toml", layer.path, kind.dir, id)
        }
    }

    pub fn layer(&self, id: &str) -> Result<&Layer> {
        self.layers
            .iter()
            .find(|l| l.id == id)
            .ok_or_else(|| anyhow!("unknown layer `{id}`"))
    }

    pub fn default_layer(&self) -> Result<&Layer> {
        self.layers
            .iter()
            .find(|l| l.default)
            .ok_or_else(|| anyhow!("no writable layer"))
    }

    /// Layer that currently holds the entity file, if any.
    pub fn locate(&self, kind: &Kind, id: &str) -> Option<&Layer> {
        self.layers
            .iter()
            .find(|l| l.root.join(kind.dir).join(format!("{id}.toml")).is_file())
    }

    /// Resolve a project-relative path; it must point into one of the layers.
    pub fn safe_path(&self, rel: &str) -> Result<PathBuf> {
        let p = Path::new(rel);
        if p.is_absolute()
            || p.components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            bail!("invalid path `{rel}`");
        }
        let inside = self
            .layers
            .iter()
            .any(|l| l.path.is_empty() || p.starts_with(&l.path));
        if !inside {
            bail!("`{rel}` is not inside a data layer");
        }
        Ok(self.root.join(p))
    }

    pub fn load(&self) -> Result<Bundle> {
        let mut load_errors = Vec::new();
        let schema = self.manifest.get("schema").and_then(J::as_u64).unwrap_or(1) as u32;
        let mut entities: BTreeMap<&'static str, BTreeMap<String, J>> = BTreeMap::new();
        let mut origins: BTreeMap<&'static str, BTreeMap<String, String>> = BTreeMap::new();
        for kind in KINDS {
            entities.insert(kind.name, BTreeMap::new());
            origins.insert(kind.name, BTreeMap::new());
        }
        for layer in &self.layers {
            // An uninitialised git submodule is an empty directory.
            let empty = std::fs::read_dir(&layer.root).map(|mut d| d.next().is_none()).unwrap_or(true);
            if !layer.root.is_dir() || empty {
                load_errors.push(LoadError {
                    path: layer.path.clone(),
                    message: format!(
                        "layer `{}` directory is missing or empty (git submodule not checked out? try `git submodule update --init`)",
                        layer.id
                    ),
                });
                continue;
            }
            for kind in KINDS {
                let dir = layer.root.join(kind.dir);
                if !dir.is_dir() {
                    continue;
                }
                for entry in walkdir::WalkDir::new(&dir).sort_by_file_name() {
                    let entry = entry?;
                    let path = entry.path();
                    if !entry.file_type().is_file()
                        || path.extension().and_then(|e| e.to_str()) != Some("toml")
                    {
                        continue;
                    }
                    let rel = path.strip_prefix(&dir)?.with_extension("");
                    let id = rel
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy())
                        .collect::<Vec<_>>()
                        .join("/");
                    let rel_display = Self::rel_path(layer, kind, &id);
                    if let Err(e) = validate_id(kind, &id) {
                        load_errors.push(LoadError { path: rel_display, message: e.to_string() });
                        continue;
                    }
                    if let Some(other) = origins[kind.name].get(&id) {
                        load_errors.push(LoadError {
                            path: rel_display,
                            message: format!("{} `{id}` is also defined in layer `{other}`; ids must be unique across layers", kind.name),
                        });
                        continue;
                    }
                    match read_toml_json(path) {
                        Ok(v) => {
                            entities.get_mut(kind.name).unwrap().insert(id.clone(), v);
                            origins.get_mut(kind.name).unwrap().insert(id, layer.id.clone());
                        }
                        Err(e) => load_errors.push(LoadError { path: rel_display, message: format!("{e:#}") }),
                    }
                }
            }
        }
        let mut project = self.manifest.clone();
        if let Some(o) = project.as_object_mut() {
            o.remove("layers");
        }
        Ok(Bundle {
            schema,
            project,
            kinds: KINDS,
            layers: self.layers.clone(),
            entities,
            origins,
            load_errors,
        })
    }

    /// Merge `data` into the entity file (format-preserving). The file stays
    /// in the layer that holds it; new entities go to `layer` or the default
    /// layer. With `dry_run` nothing is written; the old/new text is returned
    /// for a diff preview.
    pub fn write_entity(
        &self,
        kind: &Kind,
        id: &str,
        data: &Map<String, J>,
        dry_run: bool,
        layer: Option<&str>,
    ) -> Result<WriteResult> {
        validate_id(kind, id)?;
        let target = match (self.locate(kind, id), layer) {
            (Some(l), Some(want)) if l.id != want => {
                bail!("{} `{id}` already exists in layer `{}`", kind.name, l.id)
            }
            (Some(l), _) => l,
            (None, Some(want)) => self.layer(want)?,
            (None, None) => self.default_layer()?,
        };
        let rel = Self::rel_path(target, kind, id);
        if !target.writable && !dry_run {
            bail!(
                "`{rel}` belongs to the read-only layer `{}` (framework data). Bind to it from a community entity instead, or run the server with --write-all.",
                target.id
            );
        }
        let path = target.root.join(kind.dir).join(format!("{id}.toml"));
        let old = match std::fs::read_to_string(&path) {
            Ok(s) => Some(s),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        let new = match &old {
            Some(text) => {
                let mut doc: DocumentMut = text
                    .parse()
                    .with_context(|| format!("{rel} is not valid TOML; fix it by hand first"))?;
                tomlmerge::merge_document(&mut doc, data);
                doc.to_string()
            }
            None => tomlmerge::new_document(data, header_for(kind, id, data).as_deref()).to_string(),
        };
        // Make sure what we write parses back to exactly what was sent.
        let reparsed: DocumentMut = new.parse().context("internal error: produced invalid TOML")?;
        let back = tomlmerge::document_to_json(&reparsed);
        if !json_equivalent(&back, &J::Object(strip_nulls(data))) {
            bail!(
                "internal error: merged TOML does not round-trip; refusing to write.\n--- produced:\n{new}\n--- parsed back:\n{back}"
            );
        }
        let changed = old.as_deref() != Some(new.as_str());
        let created = old.is_none();
        let mut written = false;
        if changed && !dry_run {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("toml.tmp");
            std::fs::write(&tmp, &new)?;
            std::fs::rename(&tmp, &path)?;
            written = true;
        }
        Ok(WriteResult {
            path: rel,
            layer: target.id.clone(),
            old,
            new,
            changed,
            created,
            written,
        })
    }

    pub fn delete_entity(&self, kind: &Kind, id: &str) -> Result<String> {
        validate_id(kind, id)?;
        let layer = self
            .locate(kind, id)
            .ok_or_else(|| anyhow!("{} `{id}` not found", kind.name))?;
        let rel = Self::rel_path(layer, kind, id);
        if !layer.writable {
            bail!("`{rel}` belongs to the read-only layer `{}`", layer.id);
        }
        let path = layer.root.join(kind.dir).join(format!("{id}.toml"));
        std::fs::remove_file(&path).with_context(|| format!("deleting {rel}"))?;
        // Remove now-empty area directories.
        let top = layer.root.join(kind.dir);
        let mut dir = path.parent().map(Path::to_path_buf);
        while let Some(d) = dir {
            if d == top || std::fs::remove_dir(&d).is_err() {
                break;
            }
            dir = d.parent().map(Path::to_path_buf);
        }
        Ok(rel)
    }

    /// All data files (project-relative, sorted), optionally of one layer.
    pub fn all_files(&self, only: Option<&str>) -> Result<Vec<String>> {
        let mut out = vec![];
        for layer in &self.layers {
            if only.is_some_and(|o| o != layer.id) || !layer.root.is_dir() {
                continue;
            }
            for kind in KINDS {
                let dir = layer.root.join(kind.dir);
                if !dir.is_dir() {
                    continue;
                }
                for entry in walkdir::WalkDir::new(&dir).sort_by_file_name() {
                    let entry = entry?;
                    if entry.file_type().is_file()
                        && entry.path().extension().and_then(|e| e.to_str()) == Some("toml")
                    {
                        let rel = entry.path().strip_prefix(&self.root)?;
                        out.push(rel.to_string_lossy().replace('\\', "/"));
                    }
                }
            }
        }
        Ok(out)
    }

    pub fn layers_json(&self) -> J {
        json!(self.layers)
    }
}

fn header_for(kind: &Kind, id: &str, data: &Map<String, J>) -> Option<String> {
    let name = data
        .get("name")
        .and_then(|n| n.get("zh").or(Some(n)))
        .and_then(J::as_str)
        .unwrap_or(id);
    Some(format!("{} {} · {}", kind.name, id, name))
}

fn strip_nulls(m: &Map<String, J>) -> Map<String, J> {
    fn go(v: &J) -> J {
        match v {
            J::Object(m) => J::Object(strip_nulls(m)),
            J::Array(a) => J::Array(a.iter().map(go).collect()),
            x => x.clone(),
        }
    }
    m.iter()
        .filter(|(_, v)| !v.is_null())
        .map(|(k, v)| (k.clone(), go(v)))
        .collect()
}

/// Equality that ignores key order and int/float representation.
pub fn json_equivalent(a: &J, b: &J) -> bool {
    match (a, b) {
        (J::Object(x), J::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| json_equivalent(v, w)))
        }
        (J::Array(x), J::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(v, w)| json_equivalent(v, w))
        }
        (J::Number(x), J::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(p), Some(q)) => (p - q).abs() <= 1e-12 * p.abs().max(1.0),
            _ => x == y,
        },
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        let st = kind("station").unwrap();
        assert!(validate_id(st, "sjtu-minhang/xiayuan").is_ok());
        assert!(validate_id(st, "sjtu-minhang/../x").is_err());
        assert!(validate_id(st, "Sjtu/x").is_err());
        assert!(validate_id(st, "x").is_err());
    }

    fn tmp_project(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("railway-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("base/stations/a")).unwrap();
        std::fs::create_dir_all(d.join("community")).unwrap();
        std::fs::write(
            d.join("railway.toml"),
            "[[layers]]\nid = \"base\"\nwritable = false\n\n[[layers]]\nid = \"community\"\ndefault = true\n",
        )
        .unwrap();
        std::fs::write(d.join("base/stations/a/x.toml"), "name = { zh = \"X\" }\n").unwrap();
        d
    }

    #[test]
    fn layers_route_writes() {
        let d = tmp_project("layers");
        let s = Store::open(&d.join("railway.toml"), false).unwrap();
        let st = kind("station").unwrap();
        let data: Map<String, J> = serde_json::from_str(r#"{"name":{"zh":"Y"}}"#).unwrap();
        // new entity → default (community) layer
        let r = s.write_entity(st, "a/y", &data, false, None).unwrap();
        assert_eq!(r.path, "community/stations/a/y.toml");
        // base entity is read-only, but a dry run (preview) works
        assert!(s.write_entity(st, "a/x", &data, false, None).is_err());
        assert!(s.write_entity(st, "a/x", &data, true, None).is_ok());
        assert!(s.delete_entity(st, "a/x").is_err());
        // duplicate id across layers is reported
        std::fs::create_dir_all(d.join("community/stations/a")).unwrap();
        std::fs::write(d.join("community/stations/a/x.toml"), "name = { zh = \"dup\" }\n").unwrap();
        let b = s.load().unwrap();
        assert_eq!(b.origins["station"]["a/x"], "base");
        assert!(b.load_errors.iter().any(|e| e.message.contains("also defined")));
        // paths outside layers are refused
        assert!(s.safe_path("src/main.rs").is_err());
        assert!(s.safe_path("base/stations/a/x.toml").is_ok());
        // --write-all unlocks base
        let s2 = Store::open(&d.join("railway.toml"), true).unwrap();
        assert!(s2.write_entity(st, "a/x", &data, true, None).is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }
}
