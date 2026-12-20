//! Cross-file validation. Run `railway check` in CI after merging branches:
//! file-level merges can succeed in git while leaving dangling references
//! (a line pointing at a station somebody else deleted, two lines with the
//! same number, …).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use serde_json::Value as J;

use crate::store::Bundle;

#[derive(Debug, Serialize, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Serialize, Clone)]
pub struct Diagnostic {
    pub severity: Severity,
    pub path: String,
    pub kind: String,
    pub id: String,
    pub message: String,
}

pub const STATUSES: &[&str] = &["concept", "planned", "under-construction", "operating", "suspended", "closed"];
pub const MODES: &[&str] = &[
    "metro", "light-rail", "tram", "monorail", "maglev", "suburban", "intercity", "high-speed",
    "people-mover", "cable", "bus", "other",
];
pub const BINDING_ROLES: &[&str] = &["platform", "transfer", "nearby", "track"];

struct Ctx<'a> {
    out: Vec<Diagnostic>,
    bundle: &'a Bundle,
}

impl Ctx<'_> {
    fn push(&mut self, severity: Severity, kind: &str, id: &str, message: impl Into<String>) {
        let k = crate::store::kind(kind).expect("known kind");
        self.out.push(Diagnostic {
            severity,
            path: self.bundle.path_of(k, id),
            kind: kind.into(),
            id: id.into(),
            message: message.into(),
        });
    }
    fn err(&mut self, kind: &str, id: &str, m: impl Into<String>) {
        self.push(Severity::Error, kind, id, m)
    }
    fn warn(&mut self, kind: &str, id: &str, m: impl Into<String>) {
        self.push(Severity::Warning, kind, id, m)
    }
    fn exists(&self, kind: &str, id: &str) -> bool {
        self.bundle
            .entities
            .get(kind)
            .is_some_and(|m| m.contains_key(id))
    }
}

fn str_of<'a>(v: &'a J, key: &str) -> Option<&'a str> {
    v.get(key).and_then(J::as_str)
}

fn arr_of<'a>(v: &'a J, key: &str) -> &'a [J] {
    v.get(key).and_then(J::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// A stop is either `"area/slug"` or `{ station = "area/slug", … }`.
pub fn stop_station(stop: &J) -> Option<&str> {
    stop.as_str().or_else(|| str_of(stop, "station"))
}

fn is_color(s: &str) -> bool {
    let h = s.strip_prefix('#').unwrap_or("");
    (h.len() == 6 || h.len() == 3) && h.bytes().all(|b| b.is_ascii_hexdigit())
}

fn check_name(c: &mut Ctx, kind: &str, id: &str, v: &J) {
    match v.get("name") {
        Some(J::Object(m)) => {
            if !m.get("zh").is_some_and(J::is_string) {
                c.err(kind, id, "`name.zh` is required");
            }
        }
        Some(_) => c.err(kind, id, "`name` must be a table like { zh = \"…\", en = \"…\" }"),
        None => c.err(kind, id, "`name` is missing"),
    }
}

fn check_latlon(c: &mut Ctx, kind: &str, id: &str, what: &str, v: Option<&J>, bbox: Option<[f64; 4]>) {
    let Some(v) = v else {
        c.err(kind, id, format!("`{what}` is missing"));
        return;
    };
    let lat = v.get("lat").and_then(J::as_f64);
    let lon = v.get("lon").and_then(J::as_f64);
    match (lat, lon) {
        (Some(lat), Some(lon)) => {
            if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                c.err(kind, id, format!("`{what}` out of range"));
            } else if let Some([s, w, n, e]) = bbox {
                if lat < s || lat > n || lon < w || lon > e {
                    c.warn(kind, id, format!("`{what}` ({lat}, {lon}) is outside the region bbox"));
                }
            }
        }
        _ => c.err(kind, id, format!("`{what}` must be {{ lat = …, lon = … }}")),
    }
}

fn check_bindings(c: &mut Ctx, kind: &str, id: &str, v: &J) {
    let mut seen = HashSet::new();
    for b in arr_of(v, "bindings") {
        let Some(t) = str_of(b, "target") else {
            c.err(kind, id, "binding without `target`");
            continue;
        };
        if !seen.insert(t.to_string()) {
            c.err(kind, id, format!("duplicate binding `{t}`"));
        }
        let ok = match t.split_once(':') {
            Some(("osm", rest)) => rest
                .split_once('/')
                .is_some_and(|(ty, n)| matches!(ty, "node" | "way" | "relation") && n.parse::<u64>().is_ok()),
            Some((k, rid)) => {
                let exists = c.exists(k, rid);
                if crate::store::kind(k).is_ok() && !exists {
                    c.err(kind, id, format!("binding target `{t}` does not exist"));
                }
                crate::store::kind(k).is_ok()
            }
            None => false,
        };
        if !ok {
            c.err(kind, id, format!("binding target `{t}` must be `osm:node|way|relation/<id>` or `<kind>:<id>`"));
        }
        if let Some(r) = str_of(b, "role") {
            if !BINDING_ROLES.contains(&r) {
                c.warn(kind, id, format!("unknown binding role `{r}` (known: {})", BINDING_ROLES.join(", ")));
            }
        }
    }
}

/// Does a line number follow a format like `U{org}-{n}`? `{n}` = digits,
/// `{org}` = the owning school's code (any uppercase letters if unknown).
pub fn number_matches(fmt: &str, num: &str, org_code: Option<&str>) -> bool {
    let mut rest = num;
    let mut f = fmt;
    while !f.is_empty() {
        if let Some(t) = f.strip_prefix("{n}") {
            let n = rest.bytes().take_while(u8::is_ascii_digit).count();
            if n == 0 || rest.starts_with('0') {
                return false;
            }
            rest = &rest[n..];
            f = t;
        } else if let Some(t) = f.strip_prefix("{org}") {
            match org_code {
                Some(code) => match rest.strip_prefix(code) {
                    Some(r) => rest = r,
                    None => return false,
                },
                None => {
                    let n = rest.bytes().take_while(u8::is_ascii_uppercase).count();
                    if n == 0 {
                        return false;
                    }
                    rest = &rest[n..];
                }
            }
            f = t;
        } else {
            let ch = f.chars().next().unwrap();
            match rest.strip_prefix(ch) {
                Some(r) => rest = r,
                None => return false,
            }
            f = &f[ch.len_utf8()..];
        }
    }
    rest.is_empty()
}

pub fn check(bundle: &Bundle) -> Vec<Diagnostic> {
    let mut c = Ctx { out: vec![], bundle };
    let empty = BTreeMap::new();
    let ents = |k: &str| bundle.entities.get(k).unwrap_or(&empty);

    // Region bbox used for sanity warnings (union of all regions).
    let mut bbox: Option<[f64; 4]> = None;
    for (id, r) in ents("region") {
        check_name(&mut c, "region", id, r);
        match r.get("bbox").and_then(J::as_array).map(|a| a.iter().filter_map(J::as_f64).collect::<Vec<_>>()) {
            Some(b) if b.len() == 4 => {
                bbox = Some(match bbox {
                    None => [b[0], b[1], b[2], b[3]],
                    Some(o) => [o[0].min(b[0]), o[1].min(b[1]), o[2].max(b[2]), o[3].max(b[3])],
                })
            }
            _ => c.err("region", id, "`bbox = [south, west, north, east]` is required"),
        }
    }

    let mut org_codes: HashMap<String, String> = HashMap::new();
    for (id, o) in ents("org") {
        check_name(&mut c, "org", id, o);
        match str_of(o, "code") {
            Some(code) if !code.is_empty() && code.len() <= 3 && code.bytes().all(|b| b.is_ascii_uppercase()) => {
                if let Some(other) = org_codes.insert(code.to_string(), id.clone()) {
                    c.err("org", id, format!("school code `{code}` is already used by `{other}`"));
                }
            }
            Some(code) => c.err("org", id, format!("`code` `{code}` must be 1–3 uppercase letters (e.g. J for 交大)")),
            None => c.warn("org", id, "`code` (1–3 uppercase letters, used in line numbers) is missing"),
        }
        let mut seen = HashSet::new();
        for cp in arr_of(o, "campuses") {
            match str_of(cp, "id") {
                Some(cid) if seen.insert(cid) => {}
                Some(cid) => c.err("org", id, format!("duplicate campus id `{cid}`")),
                None => c.err("org", id, "campus without `id`"),
            }
        }
        if let Some(r) = str_of(o, "region") {
            if !c.exists("region", r) {
                c.err("org", id, format!("unknown region `{r}`"));
            }
        }
    }

    for (id, n) in ents("network") {
        check_name(&mut c, "network", id, n);
    }
    for (id, t) in ents("train-type") {
        check_name(&mut c, "train-type", id, t);
    }

    // Stations.
    for (id, s) in ents("station") {
        check_name(&mut c, "station", id, s);
        check_latlon(&mut c, "station", id, "location", s.get("location"), bbox);
        if let Some(org) = str_of(s, "org") {
            match ents("org").get(org) {
                None => c.err("station", id, format!("unknown org `{org}`")),
                Some(o) => {
                    if let Some(cp) = str_of(s, "campus") {
                        if !arr_of(o, "campuses").iter().any(|x| str_of(x, "id") == Some(cp)) {
                            c.err("station", id, format!("org `{org}` has no campus `{cp}`"));
                        }
                    }
                }
            }
        }
        let mut pids = HashSet::new();
        for p in arr_of(s, "platforms") {
            match str_of(p, "id") {
                Some(pid) if pids.insert(pid) => {}
                Some(pid) => c.err("station", id, format!("duplicate platform id `{pid}`")),
                None => c.err("station", id, "platform without `id`"),
            }
        }
        for t in arr_of(s, "transfers") {
            match str_of(t, "to") {
                Some(to) if to == id => c.err("station", id, "transfer to itself"),
                Some(to) if !c.exists("station", to) => {
                    c.err("station", id, format!("transfer to unknown station `{to}`"))
                }
                Some(_) => {}
                None => c.err("station", id, "transfer without `to`"),
            }
        }
        check_bindings(&mut c, "station", id, s);
    }

    // Lines.
    let mut numbers: HashMap<(String, String), Vec<String>> = HashMap::new();
    let mut used_stations: HashSet<String> = HashSet::new();
    for (id, l) in ents("line") {
        let network = id.split('/').next().unwrap_or_default();
        check_name(&mut c, "line", id, l);
        if !c.exists("network", network) {
            c.err("line", id, format!("network `{network}` (first path segment) has no networks/{network}.toml"));
        }
        let line_org = str_of(l, "org");
        if let Some(o) = line_org {
            if !c.exists("org", o) {
                c.err("line", id, format!("unknown org `{o}`"));
            }
        }
        if let Some(num) = str_of(l, "number") {
            numbers.entry((network.into(), num.into())).or_default().push(id.clone());
            let fmt = ents("network").get(network).and_then(|n| str_of(n, "number_format"));
            if let Some(fmt) = fmt {
                let code = line_org.and_then(|o| ents("org").get(o)).and_then(|o| str_of(o, "code"));
                if line_org.is_none() && fmt.contains("{org}") {
                    c.err("line", id, "`org` is required by this network's number_format");
                } else if !number_matches(fmt, num, code) {
                    c.err(
                        "line",
                        id,
                        format!("number `{num}` does not follow `{fmt}`{}", code.map(|c| format!(" (org code {c})")).unwrap_or_default()),
                    );
                }
            }
        }
        match str_of(l, "color") {
            Some(col) if is_color(col) => {}
            Some(col) => c.err("line", id, format!("`color` `{col}` is not #RRGGBB")),
            None => c.err("line", id, "`color` is required"),
        }
        if let Some(st) = str_of(l, "status") {
            if !STATUSES.contains(&st) {
                c.warn("line", id, format!("unknown status `{st}` (known: {})", STATUSES.join(", ")));
            }
        }
        if let Some(m) = str_of(l, "mode") {
            if !MODES.contains(&m) {
                c.warn("line", id, format!("unknown mode `{m}` (known: {})", MODES.join(", ")));
            }
        }
        if let Some(tt) = str_of(l, "train_type") {
            if !c.exists("train-type", tt) {
                c.err("line", id, format!("unknown train_type `{tt}`"));
            }
        }
        let routes = arr_of(l, "routes");
        if routes.is_empty() {
            c.err("line", id, "line has no `[[routes]]`");
        }
        let mut rids = HashSet::new();
        let mut adjacent: HashSet<(String, String)> = HashSet::new();
        let mut codes: HashMap<String, String> = HashMap::new();
        for r in routes {
            let rid = str_of(r, "id").unwrap_or("?");
            if !rids.insert(rid.to_string()) {
                c.err("line", id, format!("duplicate route id `{rid}`"));
            }
            let stops = arr_of(r, "stops");
            if stops.len() < 2 {
                c.err("line", id, format!("route `{rid}` needs at least 2 stops"));
            }
            let mut prev: Option<&str> = None;
            let names: Vec<&str> = stops.iter().filter_map(stop_station).collect();
            if names.len() != stops.len() {
                c.err("line", id, format!("route `{rid}`: every stop must be a station id or {{ station = … }}"));
            }
            for (i, st) in names.iter().enumerate() {
                used_stations.insert(st.to_string());
                if !c.exists("station", st) {
                    c.err("line", id, format!("route `{rid}` stop #{}: unknown station `{st}`", i + 1));
                }
                if prev == Some(st) {
                    c.err("line", id, format!("route `{rid}`: `{st}` repeated consecutively"));
                }
                if let Some(p) = prev {
                    adjacent.insert((p.to_string(), st.to_string()));
                    adjacent.insert((st.to_string(), p.to_string()));
                }
                prev = Some(st);
            }
            if r.get("loop").and_then(J::as_bool) == Some(true) {
                if let (Some(a), Some(b)) = (names.first(), names.last()) {
                    adjacent.insert((a.to_string(), b.to_string()));
                    adjacent.insert((b.to_string(), a.to_string()));
                }
            }
            for s in stops {
                if let (Some(code), Some(st)) = (str_of(s, "code"), stop_station(s)) {
                    if let Some(other) = codes.insert(code.to_string(), st.to_string()) {
                        if other != st {
                            c.err("line", id, format!("station code `{code}` used by `{other}` and `{st}`"));
                        }
                    }
                }
            }
        }
        let mut segs = HashSet::new();
        for s in arr_of(l, "segments") {
            let (Some(f), Some(t)) = (str_of(s, "from"), str_of(s, "to")) else {
                c.err("line", id, "segment needs `from` and `to`");
                continue;
            };
            let key = if f < t { (f, t) } else { (t, f) };
            if !segs.insert(key) {
                c.err("line", id, format!("duplicate segment {f} — {t}"));
            }
            if !adjacent.contains(&(f.to_string(), t.to_string())) {
                c.warn("line", id, format!("segment {f} — {t} is not between adjacent stops of any route"));
            }
            for p in arr_of(s, "via") {
                check_latlon(&mut c, "line", id, "segments.via", Some(p), bbox);
            }
        }
        check_bindings(&mut c, "line", id, l);
    }
    for ((net, num), ids) in numbers {
        if ids.len() > 1 {
            for id in &ids {
                c.err("line", id, format!("line number `{num}` is used by several {net} lines: {}", ids.join(", ")));
            }
        }
    }
    for (id, s) in ents("station") {
        if !used_stations.contains(id) && arr_of(s, "bindings").is_empty() {
            c.warn("station", id, "station is not served by any line");
        }
    }

    for e in &bundle.load_errors {
        c.out.push(Diagnostic {
            severity: Severity::Error,
            path: e.path.clone(),
            kind: String::new(),
            id: String::new(),
            message: e.message.clone(),
        });
    }
    c.out.sort_by(|a, b| (&a.severity, &a.path).cmp(&(&b.severity, &b.path)));
    c.out
}

#[cfg(test)]
mod tests {
    use super::number_matches;

    #[test]
    fn number_format() {
        assert!(number_matches("U{org}-{n}", "UJ-1", Some("J")));
        assert!(number_matches("U{org}-{n}", "UH-12", Some("H")));
        assert!(number_matches("U{org}-{n}", "UFD-3", None)); // org code unknown: any capitals
        assert!(!number_matches("U{org}-{n}", "UH-1", Some("J")));
        assert!(!number_matches("U{org}-{n}", "UJ-01", Some("J")));
        assert!(!number_matches("U{org}-{n}", "UJ1", Some("J")));
        assert!(!number_matches("U{org}-{n}", "UJ-", Some("J")));
        assert!(!number_matches("U{org}-{n}", "UJ-1x", Some("J")));
        assert!(!number_matches("U{org}-{n}", "U1J", Some("J")));
        assert!(number_matches("{n}", "15", None));
    }
}
