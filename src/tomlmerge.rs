//! Format-preserving JSON → TOML merge.
//!
//! The web editor sends whole entities as JSON. Instead of re-serialising the
//! file from scratch (which would reorder keys, drop comments and reformat
//! numbers), we patch the existing `toml_edit` document in place:
//!
//! * keys that still exist keep their position, comments and formatting;
//! * scalar values that did not change are left untouched byte-for-byte;
//! * array elements are matched by identity (`id`, `station`, `target`,
//!   `from`+`to`, `to`, or the string itself), so inserting one stop into a
//!   line only adds one line to the diff;
//! * new keys are appended at the end of their table;
//! * keys missing from the JSON are removed.
//!
//! This is what keeps concurrent edits by different people mergeable with git.

use serde_json::{Map, Value as J};
use toml_edit::{Array, ArrayOfTables, DocumentMut, InlineTable, Item, Table, Value};

/// Array-of-objects keys that are written as `[[key]]` blocks when new.
const AOT_KEYS: &[&str] = &[
    "routes",
    "segments",
    "platforms",
    "bindings",
    "transfers",
    "campuses",
    "services",
    "exits",
];

/// Array keys that are always written one element per line, because people
/// add/remove elements concurrently.
const MULTILINE_KEYS: &[&str] = &["stops", "via", "lines", "aliases", "tracks_bound"];

/// Keys whose numbers are always floats (coordinates).
const FLOAT_KEYS: &[&str] = &["lat", "lon"];

const INDENT: &str = "  ";

/// Merge `new` into `doc`, preserving as much of the existing text as possible.
pub fn merge_document(doc: &mut DocumentMut, new: &Map<String, J>) {
    merge_table(doc.as_table_mut(), new);
}

/// Render a brand-new document from JSON.
pub fn new_document(new: &Map<String, J>, header: Option<&str>) -> DocumentMut {
    let mut doc = DocumentMut::new();
    merge_document(&mut doc, new);
    if let Some(h) = header {
        let mut prefix = String::new();
        for l in h.lines() {
            prefix.push_str("# ");
            prefix.push_str(l);
            prefix.push('\n');
        }
        prefix.push('\n');
        doc.decor_mut().set_prefix(prefix);
    }
    doc
}

fn merge_table(table: &mut Table, new: &Map<String, J>) {
    let existing: Vec<String> = table.iter().map(|(k, _)| k.to_string()).collect();
    for k in existing {
        if !new.contains_key(&k) {
            table.remove(&k);
        }
    }
    for (k, v) in new {
        if v.is_null() {
            table.remove(k);
            continue;
        }
        match table.get_mut(k) {
            Some(item) => merge_item(item, k, v),
            None => {
                table.insert(k, new_item(k, v));
            }
        }
    }
}

fn merge_inline_table(table: &mut InlineTable, new: &Map<String, J>) {
    let existing: Vec<String> = table.iter().map(|(k, _)| k.to_string()).collect();
    for k in existing {
        if !new.contains_key(&k) {
            table.remove(&k);
        }
    }
    for (k, v) in new {
        if v.is_null() {
            table.remove(k);
            continue;
        }
        match table.get_mut(k) {
            Some(val) => merge_value(val, k, v),
            None => {
                let mut val = new_value(k, v);
                val.decor_mut().set_prefix(" ");
                val.decor_mut().set_suffix(if table.is_empty() { " " } else { "" });
                table.insert(k, val);
            }
        }
    }
    normalize_inline_spacing(table);
}

/// Keep `{ a = 1, b = 2 }` spacing consistent after inserts/removals.
fn normalize_inline_spacing(table: &mut InlineTable) {
    let n = table.len();
    for (i, (mut key, val)) in table.iter_mut().enumerate() {
        let kd = key.leaf_decor_mut();
        kd.set_prefix(" ");
        kd.set_suffix(" ");
        let d = val.decor_mut();
        d.set_prefix(" ");
        d.set_suffix(if i + 1 == n { " " } else { "" });
    }
}

fn merge_item(item: &mut Item, key: &str, v: &J) {
    match (&mut *item, v) {
        (Item::Table(t), J::Object(m)) => merge_table(t, m),
        (Item::ArrayOfTables(aot), J::Array(arr)) if arr.iter().all(J::is_object) => {
            merge_aot(aot, arr)
        }
        (Item::Value(val), _) if !(needs_table(key, v)) => merge_value(val, key, v),
        _ => *item = new_item(key, v),
    }
}

fn merge_value(val: &mut Value, key: &str, v: &J) {
    match (&mut *val, v) {
        (Value::InlineTable(t), J::Object(m)) => merge_inline_table(t, m),
        (Value::Array(a), J::Array(arr)) => merge_array(a, key, arr),
        _ => {
            if scalar_eq(val, v) {
                return;
            }
            let old_is_float = matches!(val, Value::Float(_));
            let mut nv = new_value_typed(key, v, old_is_float);
            *nv.decor_mut() = val.decor().clone();
            *val = nv;
        }
    }
}

fn merge_array(a: &mut Array, key: &str, arr: &[J]) {
    let was_multiline = a.iter().any(|e| {
        e.decor()
            .prefix()
            .and_then(|p| p.as_str())
            .is_some_and(|s| s.contains('\n'))
    });
    let multiline = was_multiline || want_multiline(key, arr);

    let mut old: Vec<Option<Value>> = a.iter().cloned().map(Some).collect();
    let old_ids: Vec<Option<String>> = a.iter().map(|e| identity(&value_to_json(e))).collect();
    let mut out: Vec<Value> = Vec::with_capacity(arr.len());
    for (i, nv) in arr.iter().enumerate() {
        let nid = identity(nv);
        let mut pick = None;
        if let Some(nid) = &nid {
            pick = old_ids
                .iter()
                .enumerate()
                .position(|(j, oid)| old[j].is_some() && oid.as_deref() == Some(nid.as_str()));
        } else if i < old.len() && old[i].is_some() && old_ids[i].is_none() {
            pick = Some(i);
        }
        match pick.and_then(|j| old[j].take()) {
            Some(mut ov) => {
                merge_value(&mut ov, key, nv);
                out.push(ov);
            }
            None => out.push(new_value(key, nv)),
        }
    }

    let trailing = a.trailing().as_str().map(str::to_owned);
    a.clear();
    for v in out {
        a.push_formatted(v);
    }
    if multiline {
        for e in a.iter_mut() {
            let d = e.decor_mut();
            let keep_comment = d
                .prefix()
                .and_then(|p| p.as_str())
                .filter(|s| s.contains('#'))
                .map(str::to_owned);
            d.set_prefix(keep_comment.unwrap_or_else(|| format!("\n{INDENT}")));
            d.set_suffix("");
        }
        a.set_trailing_comma(true);
        a.set_trailing(match trailing {
            Some(t) if t.contains('\n') => t,
            _ => "\n".to_string(),
        });
    } else {
        for (i, e) in a.iter_mut().enumerate() {
            let d = e.decor_mut();
            d.set_prefix(if i == 0 { "" } else { " " });
            d.set_suffix("");
        }
        a.set_trailing_comma(false);
        a.set_trailing("");
    }
}

fn merge_aot(aot: &mut ArrayOfTables, arr: &[J]) {
    let mut old: Vec<Option<Table>> = aot.iter().cloned().map(Some).collect();
    let old_positions: Vec<usize> = aot.iter().filter_map(Table::position).collect();
    let old_ids: Vec<Option<String>> = aot
        .iter()
        .map(|t| identity(&table_to_json(t)))
        .collect();
    let mut out = Vec::with_capacity(arr.len());
    for (i, nv) in arr.iter().enumerate() {
        let m = nv.as_object().expect("checked by caller");
        let nid = identity(nv);
        let mut pick = None;
        if let Some(nid) = &nid {
            pick = old_ids
                .iter()
                .enumerate()
                .position(|(j, oid)| old[j].is_some() && oid.as_deref() == Some(nid.as_str()));
        } else if i < old.len() && old[i].is_some() && old_ids[i].is_none() {
            pick = Some(i);
        }
        match pick.and_then(|j| old[j].take()) {
            Some(mut t) => {
                merge_table(&mut t, m);
                out.push(t);
            }
            None => out.push(new_table(m)),
        }
    }
    // Tables are printed in order of their document position, so re-assign
    // the old positions in the new order; otherwise a reorder (or an insert in
    // the middle) would silently be printed in the old order.
    let mut positions: Vec<usize> = old_positions;
    positions.sort_unstable();
    let mut last = None;
    aot.clear();
    for (i, mut t) in out.into_iter().enumerate() {
        if let Some(p) = positions.get(i).copied().or(last) {
            t.set_position(p);
            last = Some(p);
        }
        aot.push(t);
    }
}

// ---------------------------------------------------------------- creation

fn needs_table(key: &str, v: &J) -> bool {
    match v {
        J::Object(m) => !is_inline_object(m),
        J::Array(arr) => is_aot(key, arr),
        _ => false,
    }
}

fn is_aot(key: &str, arr: &[J]) -> bool {
    !arr.is_empty() && arr.iter().all(J::is_object) && AOT_KEYS.contains(&key)
}

/// Small objects (`name = { zh = "…", en = "…" }`, `location = { lat, lon }`)
/// stay inline; anything with nested structure becomes a `[table]`.
fn is_inline_object(m: &Map<String, J>) -> bool {
    m.len() <= 6
        && m.values().all(|v| match v {
            J::Object(_) => false,
            J::Array(a) => a.iter().all(|x| !x.is_object() && !x.is_array()) && a.len() <= 6,
            _ => true,
        })
}

fn want_multiline(key: &str, arr: &[J]) -> bool {
    MULTILINE_KEYS.contains(&key)
        || arr.len() > 6
        || arr.iter().any(|x| x.is_object() || x.is_array())
}

fn new_item(key: &str, v: &J) -> Item {
    match v {
        J::Object(m) if !is_inline_object(m) => Item::Table(new_table(m)),
        J::Array(arr) if is_aot(key, arr) => {
            let mut aot = ArrayOfTables::new();
            for x in arr {
                aot.push(new_table(x.as_object().unwrap()));
            }
            Item::ArrayOfTables(aot)
        }
        _ => Item::Value(new_value(key, v)),
    }
}

fn new_table(m: &Map<String, J>) -> Table {
    let mut t = Table::new();
    t.set_implicit(false);
    merge_table(&mut t, m);
    t
}

fn new_value(key: &str, v: &J) -> Value {
    new_value_typed(key, v, false)
}

fn new_value_typed(key: &str, v: &J, force_float: bool) -> Value {
    match v {
        J::Null => Value::from(""),
        J::Bool(b) => Value::from(*b),
        J::Number(n) => {
            if !force_float && !FLOAT_KEYS.contains(&key) {
                if let Some(i) = n.as_i64() {
                    return Value::from(i);
                }
            }
            Value::from(n.as_f64().unwrap_or(0.0))
        }
        J::String(s) => Value::from(s.as_str()),
        J::Array(arr) => {
            // Re-use merge_array's matching and formatting rules on an empty array.
            let mut fresh = Array::new();
            merge_array(&mut fresh, key, arr);
            Value::Array(fresh)
        }
        J::Object(m) => {
            let mut t = InlineTable::new();
            merge_inline_table(&mut t, m);
            Value::InlineTable(t)
        }
    }
}

// ---------------------------------------------------------------- helpers

fn scalar_eq(old: &Value, new: &J) -> bool {
    match (old, new) {
        (Value::String(s), J::String(n)) => s.value() == n,
        (Value::Boolean(b), J::Bool(n)) => b.value() == n,
        (Value::Integer(i), J::Number(n)) => n.as_i64() == Some(*i.value()),
        (Value::Float(f), J::Number(n)) => n
            .as_f64()
            .is_some_and(|x| (x - f.value()).abs() <= 1e-12 * x.abs().max(1.0)),
        (Value::Datetime(d), J::String(n)) => d.value().to_string() == *n,
        _ => false,
    }
}

/// Stable identity of an array element, used to match old and new elements.
pub fn identity(v: &J) -> Option<String> {
    match v {
        J::String(s) => Some(format!("s:{s}")),
        // by value: JavaScript sends 122.0 as 122, which must still match
        J::Number(n) => Some(format!("n:{}", n.as_f64().unwrap_or(f64::NAN))),
        J::Bool(_) => Some(format!("v:{v}")),
        J::Object(m) => {
            for k in ["id", "station", "target"] {
                if let Some(x) = m.get(k).filter(|x| !x.is_null()) {
                    return Some(format!("{k}:{x}"));
                }
            }
            if let (Some(f), Some(t)) = (m.get("from"), m.get("to")) {
                return Some(format!("ft:{f}>{t}"));
            }
            m.get("to").map(|x| format!("to:{x}"))
        }
        _ => None,
    }
}

pub fn value_to_json(v: &Value) -> J {
    match v {
        Value::String(s) => J::String(s.value().clone()),
        Value::Integer(i) => J::from(*i.value()),
        Value::Float(f) => serde_json::Number::from_f64(*f.value())
            .map(J::Number)
            .unwrap_or(J::Null),
        Value::Boolean(b) => J::Bool(*b.value()),
        Value::Datetime(d) => J::String(d.value().to_string()),
        Value::Array(a) => J::Array(a.iter().map(value_to_json).collect()),
        Value::InlineTable(t) => J::Object(
            t.iter()
                .map(|(k, v)| (k.to_string(), value_to_json(v)))
                .collect(),
        ),
    }
}

pub fn item_to_json(item: &Item) -> J {
    match item {
        Item::None => J::Null,
        Item::Value(v) => value_to_json(v),
        Item::Table(t) => table_to_json(t),
        Item::ArrayOfTables(a) => J::Array(a.iter().map(table_to_json).collect()),
    }
}

pub fn table_to_json(t: &Table) -> J {
    J::Object(
        t.iter()
            .map(|(k, v)| (k.to_string(), item_to_json(v)))
            .collect(),
    )
}

pub fn document_to_json(doc: &DocumentMut) -> J {
    table_to_json(doc.as_table())
}

/// Full write path shared by the server and the browser (WebAssembly build):
/// merge `data` into `old` (or create a new document), then verify that the
/// text parses back to exactly `data`.
pub fn merge_text(old: Option<&str>, data: &Map<String, J>, header: Option<&str>) -> Result<String, String> {
    let new = match old {
        Some(text) => {
            let mut doc: DocumentMut = text
                .parse()
                .map_err(|e| format!("existing file is not valid TOML; fix it by hand first: {e}"))?;
            merge_document(&mut doc, data);
            doc.to_string()
        }
        None => new_document(data, header).to_string(),
    };
    let reparsed: DocumentMut = new
        .parse()
        .map_err(|e| format!("internal error: produced invalid TOML: {e}"))?;
    let back = document_to_json(&reparsed);
    if !json_equivalent(&back, &J::Object(strip_nulls(data))) {
        return Err(format!(
            "internal error: merged TOML does not round-trip; refusing to write.\n--- produced:\n{new}\n--- parsed back:\n{back}"
        ));
    }
    Ok(new)
}

pub fn strip_nulls(m: &Map<String, J>) -> Map<String, J> {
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
    use serde_json::json;

    fn apply(src: &str, new: J) -> String {
        let mut doc: DocumentMut = src.parse().unwrap();
        merge_document(&mut doc, new.as_object().unwrap());
        doc.to_string()
    }

    #[test]
    fn unchanged_roundtrip_is_byte_identical() {
        let src = r#"# comment
name = { zh = "下院", en = "Xiayuan" }   # trailing
location = { lat = 31.0250000, lon = 121.4370000 }

[[platforms]]
id = "1"
length_m = 120
"#;
        let doc: DocumentMut = src.parse().unwrap();
        let j = document_to_json(&doc);
        assert_eq!(apply(src, j), src);
    }

    #[test]
    fn insert_stop_touches_one_line() {
        let src = r#"name = { zh = "1号线" }

[[routes]]
id = "main"
stops = [
  "a/x",
  # keep me
  "a/y",
  "a/z",
]
"#;
        let out = apply(
            src,
            json!({"name": {"zh": "1号线"}, "routes": [{"id": "main", "stops": ["a/x", "a/new", "a/y", "a/z"]}]}),
        );
        assert_eq!(
            out,
            r#"name = { zh = "1号线" }

[[routes]]
id = "main"
stops = [
  "a/x",
  "a/new",
  # keep me
  "a/y",
  "a/z",
]
"#
        );
    }

    #[test]
    fn changed_scalar_keeps_position_and_new_key_appends() {
        let src = "b = 1\na = 2 # two\n";
        let out = apply(src, json!({"b": 1, "a": 3, "c": "x"}));
        assert_eq!(out, "b = 1\na = 3 # two\nc = \"x\"\n");
    }

    #[test]
    fn float_stays_float() {
        let src = "location = { lat = 31.0, lon = 121.5 }\n";
        let out = apply(src, json!({"location": {"lat": 31, "lon": 121.25}}));
        assert_eq!(out, "location = { lat = 31.0, lon = 121.25 }\n");
    }

    #[test]
    fn float_array_survives_js_number_formatting() {
        // JSON from a browser: 122.0 arrives as 122
        let src = "bbox = [30.67, 120.85, 31.88, 122.0]\n";
        let out = apply(src, json!({"bbox": [30.67, 120.85, 31.88, 122]}));
        assert_eq!(out, src);
    }

    #[test]
    fn new_document_layout() {
        let j = json!({
            "name": {"zh": "下院", "en": "Xiayuan"},
            "location": {"lat": 31.025, "lon": 121.437},
            "platforms": [{"id": "1", "length_m": 120}],
            "routes": [{"id": "main", "stops": ["a/x", {"station": "a/y", "code": "0102"}]}],
        });
        let doc = new_document(j.as_object().unwrap(), Some("hello"));
        let s = doc.to_string();
        assert_eq!(
            s,
            r#"# hello

name = { zh = "下院", en = "Xiayuan" }
location = { lat = 31.025, lon = 121.437 }

[[platforms]]
id = "1"
length_m = 120

[[routes]]
id = "main"
stops = [
  "a/x",
  { station = "a/y", code = "0102" },
]
"#
        );
    }

    #[test]
    fn appended_segment_goes_after_existing_tables() {
        let src = "name = { zh = \"x\" }\n\n[[routes]]\nid = \"main\"\nstops = [\n  \"a/x\",\n  \"a/y\",\n]\n";
        let out = apply(
            src,
            json!({"name": {"zh": "x"}, "color": "#fff",
                   "routes": [{"id": "main", "stops": ["a/x", "a/y"]}],
                   "segments": [{"from": "a/x", "to": "a/y", "via": [{"lat": 31.0, "lon": 121.0}]}]}),
        );
        assert_eq!(
            out,
            "name = { zh = \"x\" }\ncolor = \"#fff\"\n\n[[routes]]\nid = \"main\"\nstops = [\n  \"a/x\",\n  \"a/y\",\n]\n\n[[segments]]\nfrom = \"a/x\"\nto = \"a/y\"\nvia = [\n  { lat = 31.0, lon = 121.0 },\n]\n"
        );
    }

    #[test]
    fn aot_reorder_and_middle_insert_are_honoured() {
        let src = "[[t]]\nid = \"a\"\n\n[[t]]\nid = \"b\"\n\n[x]\ny = 1\n";
        let out = apply(src, json!({"t": [{"id": "b"}, {"id": "n"}, {"id": "a"}], "x": {"y": 1}}));
        let back = document_to_json(&out.parse::<DocumentMut>().unwrap());
        assert_eq!(back, json!({"t": [{"id": "b"}, {"id": "n"}, {"id": "a"}], "x": {"y": 1}}));
        assert!(out.ends_with("[x]\ny = 1\n"), "{out}");
    }

    #[test]
    fn removing_aot_element_by_identity() {
        let src = r#"[[segments]]
from = "a"
to = "b"

# second
[[segments]]
from = "b"
to = "c"
"#;
        let out = apply(src, json!({"segments": [{"from": "b", "to": "c"}]}));
        // The surviving table keeps its own decor (blank line + comment).
        assert_eq!(out, "\n# second\n[[segments]]\nfrom = \"b\"\nto = \"c\"\n");
    }
}
