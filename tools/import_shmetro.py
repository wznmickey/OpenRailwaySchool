#!/usr/bin/env python3
"""Import the real Shanghai Metro from OpenStreetMap into the `base` layer.

    python3 tools/import_shmetro.py --out /tmp/shmetro.json
    railway --write-all import --layer base /tmp/shmetro.json

* Lines come from OSM route relations (one per direction / branch / service
  pattern). Directions are merged, express patterns whose stops are a subset
  of another pattern are dropped, the rest become `[[routes]]`.
* Stations are grouped by name (interchanges share one station entity) and
  placed at the OSM station object.
* Each line keeps `[[bindings]] role = "track"` to its OSM relations; the web
  page draws the real track geometry from the cached OSM layer.
* `tools/shmetro-map.json` pins name → id so re-imports never rename files.
  New stations need `pypinyin` for their slug.

Data © OpenStreetMap contributors, ODbL.
"""

import argparse
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request

AREA = 3600913067  # 上海市
ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"]
UA = "railway-map/0.1 (fantasy railway renderer; shmetro import)"

QUERY = f"""[out:json][timeout:240];
area(id:{AREA})->.a;
rel["type"="route"]["route"~"^(subway|light_rail|monorail)$"](area.a)->.r;
.r out body;
node(r.r)->.n;
.n out body;
rel(br.r)["type"="route_master"];
out body;
(
  nwr["railway"="station"]["station"~"^(subway|light_rail|monorail)$"](area.a);
  nwr["public_transport"="station"]["subway"="yes"](area.a);
);
out center tags;
"""

# Line 23 is under construction: no route relation yet. Order taken from the
# OSM construction sites (and the upstream MUR map, which drew it).
LINE23 = ["华宁路", "金平路", "东川路", "交大紫竹路", "紫竹高新区", "华东师范大学", "紫龙路", "吴泾"]

STOP_ROLES = ("stop", "stop_entry_only", "stop_exit_only")


def fetch(cache):
    if cache and os.path.exists(cache):
        return json.load(open(cache, encoding="utf-8"))
    body = urllib.parse.urlencode({"data": QUERY}).encode()
    last = None
    for ep in ENDPOINTS:
        try:
            req = urllib.request.Request(ep, data=body, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=400) as r:
                d = json.load(r)
            if cache:
                json.dump(d, open(cache, "w", encoding="utf-8"))
            return d
        except Exception as e:  # noqa: BLE001
            last = e
            print(f"{ep}: {e}", file=sys.stderr)
            time.sleep(3)
    sys.exit(f"overpass failed: {last}")


def clean(name):
    """'徐家汇（1号线）' / '东川路（在建）' → '徐家汇' / '东川路' (keeps 虹桥火车站)"""
    n = re.sub(r"[（(].*?[）)]", "", name or "").strip()
    return re.sub(r"\s*\d+号线.*$", "", n)


def slugify(name):
    try:
        from pypinyin import lazy_pinyin, load_phrases_dict
    except ImportError:
        sys.exit("pypinyin is needed to create ids for new stations: pip install pypinyin")
    load_phrases_dict({
        "长宁": [["cháng"], ["níng"]], "闵行": [["mǐn"], ["háng"]], "长江": [["cháng"], ["jiāng"]],
        "长寿": [["cháng"], ["shòu"]], "长清": [["cháng"], ["qīng"]], "长兴": [["cháng"], ["xīng"]],
        "长阳": [["cháng"], ["yáng"]], "银行": [["yín"], ["háng"]], "曲阜": [["qū"], ["fù"]],
        "莘庄": [["xīn"], ["zhuāng"]], "大场": [["dà"], ["chǎng"]], "会馆": [["huì"], ["guǎn"]],
    })
    s = "".join(lazy_pinyin(name))
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s or "station"


def dist(a, b):
    k = math.pi / 180
    x = (b[1] - a[1]) * k * math.cos((a[0] + b[0]) / 2 * k)
    y = (b[0] - a[0]) * k
    return math.hypot(x, y) * 6371000


def base_name(n):
    return re.split(r"[:：(（]", n or "")[0].strip()


def is_constr(e):
    t = e.get("tags", {})
    return "在建" in t.get("name", "") or t.get("landuse") == "construction" or t.get("railway") == "construction"


def is_subseq(short, long):
    it = iter(long)
    return all(x in it for x in short)


def contrast(hex_):
    h = hex_.lstrip("#")
    if len(h) != 6:
        return "#FFFFFF"
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return "#000000" if 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 else "#FFFFFF"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--map", default="tools/shmetro-map.json")
    ap.add_argument("--raw-cache", help="reuse/save the raw Overpass answer here")
    a = ap.parse_args()

    d = fetch(a.raw_cache)
    els = d["elements"]
    nodes = {e["id"]: e for e in els if e["type"] == "node" and "lat" in e}
    routes = [e for e in els if e["type"] == "relation" and e.get("tags", {}).get("type") == "route"]
    masters = [e for e in els if e["type"] == "relation" and e.get("tags", {}).get("type") == "route_master"]
    stations_osm = [e for e in els if e.get("tags", {}).get("railway") == "station" or e.get("tags", {}).get("public_transport") == "station"]
    idmap = json.load(open(a.map, encoding="utf-8")) if os.path.exists(a.map) else {"stations": {}, "lines": {}}

    def loc(e):
        if "lat" in e:
            return (e["lat"], e["lon"])
        c = e.get("center")
        return (c["lat"], c["lon"]) if c else None

    # station objects by clean name
    st_by_name = {}
    for e in stations_osm:
        n = clean(e["tags"].get("name"))
        p = loc(e)
        if n and p:
            st_by_name.setdefault(n, []).append((p, e))

    master_of = {}
    for m in masters:
        for mem in m.get("members", []):
            if mem["type"] == "relation":
                master_of[mem["ref"]] = m

    # group route relations into lines
    groups = {}
    for r in routes:
        t = r["tags"]
        net = t.get("network", "")
        if net and net != "上海地铁" and t.get("route") != "monorail":
            continue  # airport APM etc. stay on the OSM overlay
        m = master_of.get(r["id"])
        key = f"master:{m['id']}" if m else f"ref:{t.get('ref') or base_name(t.get('name'))}"
        g = groups.setdefault(key, {"rels": [], "master": m})
        g["rels"].append(r)

    stations = {}  # clean name → entity info
    used_ids = set(idmap["stations"].values())

    def station_for(name, near):
        n = clean(name)
        if not n:
            return None
        if n not in stations:
            # prefer operating stations over construction sites of the same name
            cands = sorted(st_by_name.get(n, []), key=lambda c: (is_constr(c[1]), dist(c[0], near) if near else 0))
            if cands and (not near or dist(cands[0][0], near) < 800):
                p, e = cands[0]
                osm = f"{e['type']}/{e['id']}"
                en = e["tags"].get("name:en", "")
                constr = is_constr(e)
            else:
                p, osm, en, constr = near, None, "", False
            sid = idmap["stations"].get(n)
            if not sid:
                base = f"shmetro/{slugify(n)}"
                sid, i = base, 2
                while sid in used_ids:
                    sid, i = f"{base}-{i}", i + 1
                used_ids.add(sid)
                idmap["stations"][n] = sid
            stations[n] = {"id": sid, "name": n, "en": re.sub(r"\s*\(.*?\)", "", en).strip(), "loc": p, "osm": osm, "constr": constr}
        return stations[n]["id"]

    lines = {}
    for key, g in sorted(groups.items()):
        rels = sorted(g["rels"], key=lambda r: r["id"])
        t0 = (g["master"] or rels[0])["tags"]
        ref = t0.get("ref") or rels[0]["tags"].get("ref") or base_name(t0.get("name"))
        seqs = []
        for r in rels:
            seq = []
            for mem in r.get("members", []):
                if mem["type"] == "node" and mem["role"] in STOP_ROLES and mem["ref"] in nodes:
                    nd = nodes[mem["ref"]]
                    sid = station_for(nd.get("tags", {}).get("name", ""), (nd["lat"], nd["lon"]))
                    if sid and (not seq or seq[-1] != sid):
                        seq.append(sid)
            if len(seq) >= 2:
                seqs.append((seq, r))
        if not seqs:
            print(f"warning: {key} ({ref}) has no usable stops", file=sys.stderr)
            continue
        # loops (first == last), drop reverse duplicates and express subsets
        pats = []
        for seq, r in sorted(seqs, key=lambda x: -len(x[0])):
            loop = len(seq) > 3 and seq[0] == seq[-1]
            if loop:
                seq = seq[:-1]
            dup = False
            for p in pats:
                ends = {seq[0], seq[-1]} == {p["stops"][0], p["stops"][-1]}
                if ends and len(set(seq) ^ set(p["stops"])) <= 2:
                    dup = True  # other direction, differing only by an OSM tagging slip
                elif seq == p["stops"] or seq[::-1] == p["stops"]:
                    dup = True
                elif loop and p["loop"] and set(seq) == set(p["stops"]):
                    dup = True
                elif is_subseq(seq, p["stops"]) or is_subseq(seq[::-1], p["stops"]):
                    dup = True
                if dup:
                    break
            if not dup:
                pats.append({"stops": seq, "loop": loop})
        mode = {"subway": "metro", "light_rail": "light-rail", "monorail": "maglev" if "磁浮" in ref else "monorail"}[rels[0]["tags"]["route"]]
        lid = idmap["lines"].get(key)
        if not lid:
            slug = f"l{ref}" if ref.isdigit() else {"浦江": "pujiang", "磁浮": "maglev"}.get(ref, slugify(ref))
            lid = f"shmetro/{slug}"
            idmap["lines"][key] = lid
        colour = (t0.get("colour") or rels[0]["tags"].get("colour") or "#888888").upper()
        zh = base_name(t0.get("name") or rels[0]["tags"].get("name"))
        zh = re.sub(r"^上海(地铁|轨道交通)", "", zh) or f"{ref}号线"
        en = base_name(t0.get("name:en") or rels[0]["tags"].get("name:en")) or (f"Line {ref}" if ref.isdigit() else "")
        ent = {"name": {"zh": zh}}
        if en:
            ent["name"]["en"] = re.sub(r"^Shanghai Metro\s*", "", en)
        ent.update({"number": ref, "color": colour, "text_color": contrast(colour), "mode": mode, "status": "operating"})
        if t0.get("operator") or rels[0]["tags"].get("operator"):
            ent["operator"] = t0.get("operator") or rels[0]["tags"].get("operator")
        ent["routes"] = []
        for i, p in enumerate(pats):
            r = {"id": "main" if i == 0 else f"branch-{i}"}
            if p["loop"]:
                r["loop"] = True
            r["stops"] = p["stops"]
            ent["routes"].append(r)
        ent["bindings"] = [{"target": f"osm:relation/{r['id']}", "name": r["tags"].get("name", ""), "role": "track"} for r in rels]
        lines[lid] = ent

    # Line 23 (under construction)
    l23 = []
    for n in LINE23:
        cands = st_by_name.get(n, [])
        near = cands[0][0] if cands else None
        if near is None:
            print(f"warning: line 23 station {n} not found in OSM", file=sys.stderr)
            continue
        l23.append(station_for(n, near))
    if len(l23) >= 2:
        key = "line23"
        lid = idmap["lines"].setdefault(key, "shmetro/l23")
        lines[lid] = {
            "name": {"zh": "23号线", "en": "Line 23"}, "number": "23", "color": "#8A8F98", "text_color": "#000000",
            "mode": "metro", "status": "under-construction",
            "note": "在建，仅收录闵行段（华宁路—吴泾）；颜色待官方公布",
            "routes": [{"id": "main", "stops": l23}],
        }

    served = {sid for l in lines.values() for r in l["routes"] for sid in r["stops"]}
    out_st = {}
    for s in stations.values():
        if not s["loc"] or s["id"] not in served:
            continue  # e.g. names only seen in a dropped (stale) route pattern
        ent = {"name": {"zh": s["name"]}}
        if s["en"]:
            ent["name"]["en"] = s["en"]
        ent["location"] = {"lat": round(s["loc"][0], 7), "lon": round(s["loc"][1], 7)}
        ent["location_source"] = "osm"
        if s["constr"]:
            ent["status"] = "under-construction"
        if s["osm"]:
            ent["osm"] = s["osm"]
        out_st[s["id"]] = ent

    out = {
        "network": {"shmetro": {
            "name": {"zh": "上海地铁", "en": "Shanghai Metro", "short": "SHM"},
            "region": "shanghai", "fictional": False,
            "source": "OpenStreetMap contributors (ODbL), tools/import_shmetro.py",
        }},
        "station": dict(sorted(out_st.items())),
        "line": dict(sorted(lines.items())),
    }
    json.dump(out, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    idmap["stations"] = dict(sorted(idmap["stations"].items()))
    idmap["lines"] = dict(sorted(idmap["lines"].items()))
    json.dump(idmap, open(a.map, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"{len(out_st)} stations, {len(lines)} lines → {a.out}")
    for lid, l in lines.items():
        print(f"  {lid:22} {l['number']:>4} {l['name']['zh']:10} " + " | ".join(f"{r['id']}:{len(r['stops'])}{'⟳' if r.get('loop') else ''}" for r in l["routes"]))


if __name__ == "__main__":
    main()
