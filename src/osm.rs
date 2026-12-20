//! Real-world metro / rail data from OpenStreetMap via the Overpass API.
//!
//! The raw Overpass answer is large, so it is reduced to a compact layer file
//! (`cache/osm/<region>-<layer>.json`) that the web page draws directly:
//!
//! ```json
//! { "layer": "metro", "lines": [{ "key", "ref", "name", "colour", "route",
//!   "osm": ["relation/1", …], "paths": [[[lat, lon], …], …] }],
//!   "stations": [{ "osm": "node/1", "name", "name_en", "lat", "lon",
//!   "kind", "lines": ["1", "5"] }] }
//! ```
//!
//! Data © OpenStreetMap contributors, ODbL.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Value as J};

pub const LAYERS: &[&str] = &["metro", "rail"];
const DEFAULT_OVERPASS: &str = "https://overpass-api.de/api/interpreter";
const USER_AGENT: &str = concat!("railway-map/", env!("CARGO_PKG_VERSION"), " (fantasy railway renderer)");

#[derive(Debug, Serialize)]
struct Line {
    key: String,
    #[serde(rename = "ref")]
    ref_: String,
    name: String,
    name_en: String,
    colour: String,
    route: String,
    network: String,
    highspeed: bool,
    osm: Vec<String>,
    paths: Vec<Vec<[f64; 2]>>,
    #[serde(skip)]
    stops: Vec<[f64; 2]>,
    #[serde(skip)]
    seen_ways: HashSet<u64>,
}

#[derive(Debug, Serialize)]
struct Station {
    osm: String,
    name: String,
    name_en: String,
    lat: f64,
    lon: f64,
    kind: String,
    lines: Vec<String>,
}

pub fn cache_path(cache_dir: &Path, region: &str, layer: &str) -> PathBuf {
    cache_dir.join("osm").join(format!("{region}-{layer}.json"))
}

/// Region settings read from `regions/<id>.toml`.
pub struct RegionOsm {
    pub selector: String,
    pub endpoints: Vec<String>,
}

pub fn region_osm(region: &J) -> Result<RegionOsm> {
    let osm = region.get("osm");
    let selector = if let Some(area) = osm.and_then(|o| o.get("area")).and_then(J::as_str) {
        let (ty, id) = area
            .split_once('/')
            .ok_or_else(|| anyhow!("osm.area must look like relation/913067"))?;
        let id: u64 = id.parse().context("osm.area id")?;
        let base = match ty {
            "relation" => 3_600_000_000u64,
            "way" => 2_400_000_000u64,
            _ => bail!("osm.area must be a relation or way"),
        };
        format!("area(id:{})", base + id)
    } else {
        let b: Vec<f64> = region
            .get("bbox")
            .and_then(J::as_array)
            .map(|a| a.iter().filter_map(J::as_f64).collect())
            .unwrap_or_default();
        if b.len() != 4 {
            bail!("region needs osm.area or bbox");
        }
        format!("bbox:{},{},{},{}", b[0], b[1], b[2], b[3])
    };
    let endpoints = match osm.and_then(|o| o.get("overpass")) {
        Some(J::String(s)) => vec![s.clone()],
        Some(J::Array(a)) => a.iter().filter_map(J::as_str).map(String::from).collect(),
        _ => vec![DEFAULT_OVERPASS.to_string()],
    };
    Ok(RegionOsm { selector, endpoints })
}

fn query(layer: &str, selector: &str) -> Result<String> {
    // `selector` is either `area(id:…)` or `bbox:s,w,n,e`.
    let (head, f) = if let Some(b) = selector.strip_prefix("bbox:") {
        (String::new(), format!("({b})"))
    } else {
        (format!("{selector}->.a;\n"), "(area.a)".to_string())
    };
    Ok(match layer {
        "metro" => format!(
            r#"[out:json][timeout:240];
{head}relation["type"="route"]["route"~"^(subway|light_rail|monorail|tram)$"]{f};
out geom;
way["railway"="construction"]["construction"~"^(subway|light_rail|monorail)$"]{f};
out geom;
(
  nwr["railway"="station"]["station"~"^(subway|light_rail|monorail)$"]{f};
  nwr["public_transport"="station"]["subway"="yes"]{f};
  node["railway"="tram_stop"]{f};
);
out center tags;
"#
        ),
        "rail" => format!(
            r#"[out:json][timeout:240];
{head}(
  way["railway"="rail"]["usage"~"^(main|branch)$"]{f};
  way["railway"="rail"]["highspeed"="yes"]{f};
);
out geom;
(
  nwr["railway"~"^(station|halt)$"]["station"!~"^(subway|light_rail|monorail|tram)$"]["subway"!="yes"]["train"!="no"]{f};
);
out center tags;
"#
        ),
        _ => bail!("unknown layer `{layer}` (known: {})", LAYERS.join(", ")),
    })
}

pub async fn fetch(region_id: &str, region: &J, layer: &str, cache_dir: &Path) -> Result<J> {
    let cfg = region_osm(region)?;
    let q = query(layer, &cfg.selector)?;
    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(900))
        .build()?;
    let mut last_err = None;
    let mut raw = None;
    for ep in &cfg.endpoints {
        eprintln!("[osm] fetching {region_id}/{layer} from {ep} …");
        if let Some(e) = &last_err {
            eprintln!("[osm]   failed: {e:#}");
        }
        match client.post(ep).form(&[("data", q.as_str())]).send().await {
            Ok(r) if r.status().is_success() => match r.json::<J>().await {
                Ok(j) => {
                    raw = Some(j);
                    break;
                }
                Err(e) => last_err = Some(anyhow!("{ep}: bad JSON: {e}")),
            },
            Ok(r) => {
                let st = r.status();
                let body = r.text().await.unwrap_or_default();
                last_err = Some(anyhow!("{ep}: HTTP {st}: {}", body.chars().take(300).collect::<String>()));
            }
            Err(e) => last_err = Some(anyhow!("{ep}: {e}")),
        }
    }
    let raw = raw.ok_or_else(|| last_err.unwrap_or_else(|| anyhow!("no overpass endpoint configured")))?;
    if let Some(remark) = raw.get("remark").and_then(J::as_str) {
        // Overpass reports timeouts / memory exhaustion here with HTTP 200.
        if remark.contains("error") {
            bail!("overpass: {remark}");
        }
    }
    let out = reduce(layer, region_id, &raw);
    let path = cache_path(cache_dir, region_id, layer);
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(&path, serde_json::to_vec(&out)?)?;
    eprintln!(
        "[osm] wrote {} ({} lines, {} stations)",
        path.display(),
        out["lines"].as_array().map_or(0, Vec::len),
        out["stations"].as_array().map_or(0, Vec::len)
    );
    Ok(out)
}

fn r6(x: f64) -> f64 {
    (x * 1e6).round() / 1e6
}

fn tag<'a>(e: &'a J, k: &str) -> &'a str {
    e.get("tags").and_then(|t| t.get(k)).and_then(J::as_str).unwrap_or("")
}

fn geometry(g: Option<&J>) -> Vec<[f64; 2]> {
    g.and_then(J::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|p| Some([r6(p.get("lat")?.as_f64()?), r6(p.get("lon")?.as_f64()?)]))
                .collect()
        })
        .unwrap_or_default()
}

/// "上海地铁1号线（富锦路→莘庄）" → "上海地铁1号线"
fn base_name(n: &str) -> String {
    let cut = n
        .find(['(', '（', ':', '：'])
        .unwrap_or(n.len());
    n[..cut].trim().to_string()
}

fn reduce(layer: &str, region: &str, raw: &J) -> J {
    let empty = vec![];
    let elements = raw.get("elements").and_then(J::as_array).unwrap_or(&empty);
    let mut lines: BTreeMap<String, Line> = BTreeMap::new();
    let mut stations = Vec::new();

    for e in elements {
        let ty = e.get("type").and_then(J::as_str).unwrap_or("");
        let id = e.get("id").and_then(J::as_u64).unwrap_or(0);
        let is_station = e.get("tags").is_some()
            && (matches!(tag(e, "railway"), "station" | "halt" | "tram_stop")
                || tag(e, "public_transport") == "station");
        if ty == "relation" && !is_station {
            let route = tag(e, "route").to_string();
            let r = tag(e, "ref");
            let name = base_name(tag(e, "name"));
            let key = format!("{route}|{}|{}", tag(e, "network"), if r.is_empty() { &name } else { r });
            let line = lines.entry(key.clone()).or_insert_with(|| Line {
                key,
                ref_: r.to_string(),
                name: name.clone(),
                name_en: base_name(tag(e, "name:en")),
                colour: String::new(),
                route: route.clone(),
                network: tag(e, "network").to_string(),
                highspeed: false,
                osm: vec![],
                paths: vec![],
                stops: vec![],
                seen_ways: HashSet::new(),
            });
            line.osm.push(format!("relation/{id}"));
            if line.colour.is_empty() {
                line.colour = tag(e, "colour").to_string();
            }
            for m in e.get("members").and_then(J::as_array).unwrap_or(&empty) {
                match m.get("type").and_then(J::as_str) {
                    Some("way") => {
                        let role = m.get("role").and_then(J::as_str).unwrap_or("");
                        if role.starts_with("platform") {
                            continue;
                        }
                        let wid = m.get("ref").and_then(J::as_u64).unwrap_or(0);
                        if line.seen_ways.insert(wid) {
                            let g = geometry(m.get("geometry"));
                            if g.len() >= 2 {
                                line.paths.push(g);
                            }
                        }
                    }
                    Some("node") => {
                        if let (Some(lat), Some(lon)) = (
                            m.get("lat").and_then(J::as_f64),
                            m.get("lon").and_then(J::as_f64),
                        ) {
                            line.stops.push([lat, lon]);
                        }
                    }
                    _ => {}
                }
            }
        } else if ty == "way" && !is_station {
            // Plain ways grouped by name: national rail, or metro lines
            // under construction (railway=construction).
            let constr = tag(e, "railway") == "construction";
            let route = if constr { "construction" } else { "train" };
            let name = tag(e, "name");
            let key = format!("{route}|{}", if name.is_empty() { "(unnamed)" } else { name });
            let display = match (name.is_empty(), constr) {
                (true, true) => "在建线路",
                _ => name,
            };
            let line = lines.entry(key.clone()).or_insert_with(|| Line {
                key,
                ref_: tag(e, "ref").to_string(),
                name: display.to_string(),
                name_en: tag(e, "name:en").to_string(),
                colour: tag(e, "colour").to_string(),
                route: route.into(),
                network: String::new(),
                highspeed: false,
                osm: vec![],
                paths: vec![],
                stops: vec![],
                seen_ways: HashSet::new(),
            });
            line.highspeed |= tag(e, "highspeed") == "yes";
            if line.osm.len() < 50 {
                line.osm.push(format!("way/{id}"));
            }
            let g = geometry(e.get("geometry"));
            if g.len() >= 2 {
                line.paths.push(g);
            }
        } else if is_station {
            let (lat, lon) = match ty {
                "node" => (e.get("lat").and_then(J::as_f64), e.get("lon").and_then(J::as_f64)),
                _ => (
                    e.get("center").and_then(|c| c.get("lat")).and_then(J::as_f64),
                    e.get("center").and_then(|c| c.get("lon")).and_then(J::as_f64),
                ),
            };
            let (Some(lat), Some(lon)) = (lat, lon) else { continue };
            let name = tag(e, "name");
            if name.is_empty() {
                continue;
            }
            let kind = match (tag(e, "railway"), tag(e, "station")) {
                ("tram_stop", _) => "tram",
                (_, "") if layer == "metro" => "subway",
                (_, "") => "train",
                (_, s) => s,
            };
            stations.push(Station {
                osm: format!("{ty}/{id}"),
                name: name.to_string(),
                name_en: tag(e, "name:en").to_string(),
                lat: r6(lat),
                lon: r6(lon),
                kind: kind.to_string(),
                lines: vec![],
            });
        }
    }

    // Deduplicate stations: the same station is often mapped both as a node
    // and as an area; keep the first one with a given name within ~600 m.
    let mut kept: Vec<Station> = Vec::new();
    for s in stations {
        if !kept
            .iter()
            .any(|k| k.name == s.name && dist_m(k.lat, k.lon, s.lat, s.lon) < 600.0)
        {
            kept.push(s);
        }
    }

    // Which lines stop at each station (stop positions within 400 m).
    let mut by_station: HashMap<usize, Vec<String>> = HashMap::new();
    for line in lines.values() {
        let label = if line.ref_.is_empty() { line.name.clone() } else { line.ref_.clone() };
        for (i, s) in kept.iter().enumerate() {
            if line
                .stops
                .iter()
                .any(|p| dist_m(p[0], p[1], s.lat, s.lon) < 400.0)
            {
                let v = by_station.entry(i).or_default();
                if !v.contains(&label) {
                    v.push(label.clone());
                }
            }
        }
    }
    for (i, v) in by_station {
        kept[i].lines = v;
    }

    let lines: Vec<&Line> = lines.values().filter(|l| !l.paths.is_empty()).collect();
    json!({
        "layer": layer,
        "region": region,
        "fetched_at": unix_now(),
        "attribution": "© OpenStreetMap contributors (ODbL)",
        "lines": lines,
        "stations": kept,
    })
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn dist_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let k = std::f64::consts::PI / 180.0;
    let x = (lon2 - lon1) * k * ((lat1 + lat2) * 0.5 * k).cos();
    let y = (lat2 - lat1) * k;
    (x * x + y * y).sqrt() * 6_371_000.0
}
