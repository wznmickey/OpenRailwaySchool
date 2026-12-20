#!/usr/bin/env python3
"""Import the upstream Rail Map Painter (RMP) export into one-file-per-entity data.

The RMP file only has schematic x/y positions, so real coordinates come from a
separate geocoding file (see README, "导入上游数据").

    python3 tools/import_rmp.py UPSTREAM/railway.json GEO.json CLUSTERS.json \
        --map tools/rmp-map.json --out /tmp/import.json
    railway import --layer community /tmp/import.json

Line numbers follow the community network's `U{org}-{n}` (e.g. UJ-1, line
name 「UJ-1线」): org is the school code from community/orgs/*.toml (交大 J,
华师大 H), n is assigned by line size (most stations first) per school. Stations that are real metro stations
are bound (`role = "platform"`, i.e. a virtual platform) to the real station
entity in base/stations/shmetro/.

`tools/rmp-map.json` records which RMP key became which station/line id. It is
reused on every run so that re-importing a newer upstream file keeps ids (and
therefore file paths) stable; only new stations need `pypinyin` for a slug.
"""

import argparse
import collections
import glob
import json
import math
import os
import re
import sys
import tomllib

DISTRICT = {  # cluster → area for off-campus / real-world places
    "minhang": "minhang",
    "zizhu-park": "minhang",
    "ecnu-minhang": "minhang",
    "xuhui": "xuhui",
    "changning": "changning",
    "huangpu-ruijin": "huangpu",
}
# Places in the Minhang / ECNU clusters that are not on a campus.
OFF_CAMPUS = {
    "剑川路", "东川路", "零号湾", "紫竹高新区", "交大紫竹路", "永德路", "闵行幼儿园", "交大新村", "实验小学",
    "二附中", "五院", "金平路", "附中闵行", "江川路", "闵行中学", "江川路小学南", "华宁路", "江川路小学北",
    "沧源科技园", "信息数码港", "紫星路", "紫叶广场", "兰香湖", "宝龙城", "吴泾", "紫龙路", "东海职业学院",
    "大零号湾艺术中心", "华东师范大学",
}
CAMPUS = {  # cluster → (org, campus, area)
    "minhang": ("sjtu", "minhang", "sjtu-minhang"),
    "xuhui": ("sjtu", "xuhui", "sjtu-xuhui"),
    "changning": ("sjtu", "changning", "sjtu-changning"),
    "huangpu-ruijin": ("sjtu", "huangpu", "sjtu-huangpu"),
    "ecnu-minhang": ("ecnu", "minhang", "ecnu-minhang"),
}
CLUSTER_ZH = {"xuhui": "徐汇", "changning": "长宁", "huangpu-ruijin": "黄浦", "ecnu-minhang": "华师大", "minhang": "闵行", "zizhu-park": "紫竹"}


def norm_name(s):
    return s.replace("　", "").replace("Ｂ", "B").replace("Ａ", "A").strip()


def slugify(name):
    try:
        from pypinyin import lazy_pinyin, load_phrases_dict
    except ImportError:
        sys.exit("pypinyin is needed to create ids for new stations: pip install pypinyin")
    load_phrases_dict({"长宁": [["cháng"], ["níng"]], "闵行": [["mǐn"], ["háng"]]})
    s = "".join(lazy_pinyin(name.replace("/", "-")))
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s or "station"


def dist_m(a, b):
    k = math.pi / 180
    x = (b[1] - a[1]) * k * math.cos((a[0] + b[0]) / 2 * k)
    y = (b[0] - a[0]) * k
    return math.hypot(x, y) * 6371000


def contrast(hex_):
    h = hex_.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return "#000000" if 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 else "#FFFFFF"


def r7(x):
    return round(x, 7)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("rmp")
    ap.add_argument("geo")
    ap.add_argument("clusters", help="stations_input.json with cluster hints")
    ap.add_argument("--map", default="tools/rmp-map.json")
    ap.add_argument("--base", default="base", help="framework layer (real metro stations)")
    ap.add_argument("--community", default="community", help="community layer (orgs with codes)")
    ap.add_argument("--network", default="sur")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    rmp = json.load(open(a.rmp, encoding="utf-8"))
    geo = json.load(open(a.geo, encoding="utf-8"))
    clusters = {o["key"]: o["cluster"] for o in json.load(open(a.clusters, encoding="utf-8"))}
    idmap = json.load(open(a.map, encoding="utf-8")) if os.path.exists(a.map) else {"stations": {}, "lines": {}}
    # real stations (framework layer) by name
    real = collections.defaultdict(list)
    for f in glob.glob(os.path.join(a.base, "stations", "*", "*.toml")):
        t = tomllib.load(open(f, "rb"))
        sid = os.path.relpath(f, os.path.join(a.base, "stations"))[:-5].replace(os.sep, "/")
        real[t["name"]["zh"]].append((sid, t))
    org_code = {}
    for f in glob.glob(os.path.join(a.community, "orgs", "*.toml")):
        org_code[os.path.basename(f)[:-5]] = tomllib.load(open(f, "rb")).get("code")

    g = rmp["graph"]
    nodes = {n["key"]: n for n in g["nodes"]}

    def rmp_name(k):
        at = nodes[k]["attributes"]
        v = at.get(at["type"], {})
        return norm_name(v.get("names", [""])[0]) if isinstance(v, dict) else ""

    # ------------------------------------------------------------ stations
    stations = {}  # rmp key → (id, entity)
    used = {sid for sid in idmap["stations"].values()}
    for k, n in nodes.items():
        if not k.startswith("stn_"):
            continue
        name = rmp_name(k)
        gk = geo.get(k)
        if not gk:
            print(f"warning: no coordinates for {k} {name}, skipped", file=sys.stderr)
            continue
        cl = clusters.get(k, "minhang")
        is_real = bool(gk.get("real_station"))
        off = is_real or name in OFF_CAMPUS or cl == "zizhu-park"
        org = campus = None
        if off:
            area = DISTRICT[cl]
        else:
            org, campus, area = CAMPUS[cl]
            if cl == "huangpu-ruijin" and name.startswith("瑞金"):
                campus, area = "ruijin", "sjtu-ruijin"
        sid = idmap["stations"].get(k)
        if not sid:
            base = f"{area}/{slugify(name)}"
            sid, i = base, 2
            while sid in used:
                sid, i = f"{base}-{i}", i + 1
            used.add(sid)
            idmap["stations"][k] = sid

        lat, lon = gk["lat"], gk["lon"]
        ent = {"name": {"zh": name}}
        bindings = []
        if is_real:
            # Virtual platform of the real metro station entity (base layer).
            names = {name, re.sub(r"[（(].*?[）)]", "", gk.get("osm_name") or "")}
            cands = sorted(
                (dist_m((lat, lon), (t["location"]["lat"], t["location"]["lon"])), sid, t)
                for n_ in names for sid, t in real.get(n_, [])
            )
            cands = [c for c in cands if c[0] < 1500]
            if cands:
                _, rsid, t = cands[0]
                lat, lon = t["location"]["lat"], t["location"]["lon"]
                if t["name"].get("en"):
                    ent["name"]["en"] = t["name"]["en"]
                bindings.append({"target": f"station:{rsid}", "name": t["name"]["zh"], "role": "platform"})
            else:
                print(f"warning: real station {name} not found in {a.base}", file=sys.stderr)
        if org:
            ent["org"] = org
            ent["campus"] = campus
        ent["location"] = {"lat": r7(lat), "lon": r7(lon)}
        ent["location_source"] = "osm" if is_real else gk.get("quality", "estimated")
        if bindings:
            ent["bindings"] = bindings
        stations[k] = (sid, ent, cl)

    st_ent = {sid: ent for sid, ent, _ in stations.values()}

    def loc_of(sid):
        p = st_ent[sid]["location"]
        return (p["lat"], p["lon"])

    # ------------------------------------------------------------ edge groups
    def group_of(e):
        at = e["attributes"]
        st = at["style"]
        v = at.get(st, {})
        if st in ("river", "bjsubway-dotted"):  # decoration / real-world metro drawn for reference
            return None
        if st == "shmetro-virtual-int":
            return "transfer"
        if st == "gzmtr-virtual-int":
            # Real Shanghai Metro Line 23 (under construction): 华宁路 … 吴泾.
            # Shown by the real-world OSM layer, so not imported as a MUR line.
            return None
        if st == "dual-color":
            return "dual-color"
        if st == "china-railway":
            return "china-railway"
        col = v.get("color")
        if not col:
            return None
        return f"{col[1]}:{col[2].lower()}" if col[0] == "shanghai" else f"other:{col[2].lower()}"

    groups = collections.defaultdict(list)
    under_constr = set()
    for e in g["edges"]:
        gr = group_of(e)
        if not gr:
            continue
        s, t = e["source"], e["target"]
        if s == t:
            continue
        groups[gr].append((s, t))
        if e["attributes"]["style"] == "mrt-under-constr":
            under_constr.add(frozenset((s, t)))

    def contract(edges):
        """Remove RMP bend points (misc_node_*) by joining their neighbours."""
        adj = collections.defaultdict(set)
        for s, t in edges:
            adj[s].add(t)
            adj[t].add(s)
        out = set()
        for s, t in edges:
            if s.startswith("stn_") and t.startswith("stn_"):
                out.add(frozenset((s, t)))
        for m in [x for x in adj if not x.startswith("stn_")]:
            nb = [x for x in adj[m]]
            # walk through chains of bend points
            ends = []
            for start in nb:
                prev, cur = m, start
                while not cur.startswith("stn_"):
                    nxt = [x for x in adj[cur] if x != prev]
                    if not nxt:
                        break
                    prev, cur = cur, nxt[0]
                if cur.startswith("stn_"):
                    ends.append(cur)
            ends = sorted(set(ends))
            for i in range(len(ends)):
                for j in range(i + 1, len(ends)):
                    out.add(frozenset((ends[i], ends[j])))
        # sorted: set iteration order is randomised per process, ids must not churn
        return sorted(tuple(sorted(e)) for e in out if len(e) == 2 and all(x in stations for x in e))

    # transfers
    for s, t in contract(groups.pop("transfer", [])):
        a_id, b_id = stations[s][0], stations[t][0]
        src, dst = (s, b_id) if a_id < b_id else (t, a_id)
        ent = stations[src][1]
        ent.setdefault("transfers", [])
        if not any(x["to"] == dst for x in ent["transfers"]):
            ent["transfers"].append({"to": dst, "kind": "virtual"})

    def components(edges):
        adj = collections.defaultdict(set)
        for s, t in edges:
            adj[s].add(t)
            adj[t].add(s)
        seen, comps = set(), []
        for n in sorted(adj):
            if n in seen:
                continue
            stack, comp = [n], set()
            while stack:
                x = stack.pop()
                if x in comp:
                    continue
                comp.add(x)
                stack.extend(adj[x] - comp)
            seen |= comp
            comps.append(sorted(comp))
        return comps, adj

    def xy(k):
        at = nodes[k]["attributes"]
        return at["x"], at["y"]

    def longest_path(edge_set, adj_all, start_nodes):
        adj = collections.defaultdict(set)
        for e in edge_set:
            s, t = tuple(e)
            adj[s].add(t)
            adj[t].add(s)
        best = []

        def dfs(path, used_n):
            nonlocal best
            if len(path) > len(best):
                best = list(path)
            for nb in sorted(adj[path[-1]]):
                if nb not in used_n:
                    used_n.add(nb)
                    path.append(nb)
                    dfs(path, used_n)
                    path.pop()
                    used_n.discard(nb)

        ends = [n for n in start_nodes if len(adj[n]) == 1] or start_nodes
        for n in sorted(ends):
            dfs([n], {n})
        return best

    def orient(path):
        (x0, y0), (x1, y1) = xy(path[0]), xy(path[-1])
        if abs(x1 - x0) >= abs(y1 - y0):
            return path if x0 <= x1 else path[::-1]
        return path if y0 <= y1 else path[::-1]

    def decompose(comp_edges):
        """Split a connected edge set into routes: [(stops, loop)]."""
        edge_set = {frozenset(e) for e in comp_edges}
        nodes_in = sorted({x for e in edge_set for x in e})
        deg = collections.Counter(x for e in edge_set for x in e)
        if all(deg[n] == 2 for n in nodes_in) and len(nodes_in) >= 3:
            # simple cycle → loop route starting at the western-most station
            adj = collections.defaultdict(list)
            for e in edge_set:
                s, t = tuple(e)
                adj[s].append(t)
                adj[t].append(s)
            start = min(nodes_in, key=lambda n: xy(n))
            nb = sorted(adj[start], key=lambda n: xy(n)[1])
            path, prev, cur = [start], start, nb[0]
            while cur != start:
                path.append(cur)
                nxt = [x for x in adj[cur] if x != prev]
                prev, cur = cur, nxt[0]
            return [(path, True)]
        routes = []
        remaining = set(edge_set)
        while remaining:
            ns = sorted({x for e in remaining for x in e})
            p = longest_path(remaining, None, ns)
            if len(p) < 2:
                break
            routes.append((orient(p), False))
            for i in range(len(p) - 1):
                remaining.discard(frozenset((p[i], p[i + 1])))
        return routes

    # ------------------------------------------------------------ lines
    drafts = []  # (map key, entity without number/name, upstream label)
    for gkey in sorted(groups):
        edges = contract(groups[gkey])
        if not edges:
            continue
        comps, _ = components(edges)
        # bucket components by cluster (majority of their stations); the
        # Shanghai-palette lines and the maglev express stay one line each
        by_cluster = collections.defaultdict(list)
        for comp in comps:
            cl = collections.Counter(stations[k][2] for k in comp).most_common(1)[0][0]
            if gkey.startswith("sh") or gkey == "dual-color":
                cl = "all"
            by_cluster[cl].append(set(comp))
        for cl, comps_in in sorted(by_cluster.items()):
            comp_nodes = set().union(*comps_in)
            comp_edges = [e for e in edges if e[0] in comp_nodes]
            routes = []
            for comp in comps_in:
                routes += decompose([e for e in comp_edges if e[0] in comp])
            routes.sort(key=lambda r: -len(r[0]))
            if gkey.startswith("sh"):
                color = gkey.split(":")[1].upper()
                label = f"{gkey.split(':')[0][2:]}号线（上海配色 {gkey.split(':')[0]}）"
                ent = {"color": color, "mode": "metro", "status": "concept", "train_type": "mur-a6"}
            elif gkey == "dual-color":
                label = "校际磁浮快线（磁浮双色）"
                ent = {"color": "#008B9A", "secondary_color": "#F5A74E", "mode": "maglev", "status": "concept",
                       "style": "dual", "train_type": "mur-intercity"}
            elif gkey == "china-railway":
                label = f"{CLUSTER_ZH.get(cl, '')}市域线（国铁样式）"
                ent = {"color": "#000000", "mode": "suburban", "status": "concept", "style": "rail",
                       "train_type": "mur-intercity"}
            else:
                color = gkey.split(":")[1].upper()
                label = f"{CLUSTER_ZH.get(cl, '')} {color} 线"
                ent = {"color": color, "mode": "metro", "status": "concept", "train_type": "mur-tram"}
            ent["text_color"] = contrast(ent["color"])
            ent["routes"] = []
            for i, (stops, loop) in enumerate(routes):
                r = {"id": "main" if i == 0 else f"branch-{i}"}
                if loop:
                    r["loop"] = True
                r["stops"] = [stations[k][0] for k in stops]
                ent["routes"].append(r)
            segs = [
                {"from": stations[e[0]][0], "to": stations[e[1]][0], "status": "under-construction"}
                for e in comp_edges if frozenset(e) in under_constr
            ]
            if segs:
                ent["segments"] = segs
            uniq = {s for r in ent["routes"] for s in r["stops"]}
            orgs = collections.Counter(st_ent[sid].get("org") for sid in uniq if st_ent[sid].get("org"))
            org = orgs.most_common(1)[0][0] if orgs else "sjtu"
            length = sum(
                dist_m(loc_of(r["stops"][i]), loc_of(r["stops"][i + 1]))
                for r in ent["routes"] for i in range(len(r["stops"]) - 1)
            )
            drafts.append({"key": f"{gkey}@{cl}", "ent": ent, "label": label, "org": org,
                           "size": (len(uniq), length)})

    # Numbering: U{org code}-{n}, n by size (most stations, then longest) per
    # school. Ids are pinned in the map file, so later imports never renumber.
    lines = {}
    taken = set(idmap["lines"].values())
    by_org = collections.defaultdict(list)
    for dr in drafts:
        by_org[dr["org"]].append(dr)
    for org, ds in sorted(by_org.items()):
        code = org_code.get(org) or org[0].upper()
        used_n = {int(m.group(1)) for lid in taken if (m := re.fullmatch(rf"{a.network}/u{code.lower()}-(\d+)", lid))}
        ds.sort(key=lambda d: (-d["size"][0], -d["size"][1], d["key"]))
        n = 0
        for dr in ds:
            lid = idmap["lines"].get(dr["key"])
            if lid:
                num = int(re.fullmatch(rf"{a.network}/u{code.lower()}-(\d+)", lid).group(1))
            else:
                n += 1
                while n in used_n:
                    n += 1
                num = n
                lid = f"{a.network}/u{code.lower()}-{num}"
                idmap["lines"][dr["key"]] = lid
                used_n.add(num)
            number = f"U{code}-{num}"
            ent = {"name": {"zh": f"{number}线", "en": f"Line {number}"}, "number": number, "org": org}
            ent.update(dr["ent"])
            ent["note"] = f"上游原图：{dr['label']}"
            lines[lid] = ent

    out = {
        "station": {sid: ent for sid, ent, _ in stations.values()},
        "line": lines,
    }
    json.dump(out, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    os.makedirs(os.path.dirname(a.map) or ".", exist_ok=True)
    idmap["stations"] = dict(sorted(idmap["stations"].items()))
    idmap["lines"] = dict(sorted(idmap["lines"].items()))
    json.dump(idmap, open(a.map, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    q = collections.Counter(e["location_source"] for e in out["station"].values())
    print(f"{len(out['station'])} stations ({dict(q)}), {len(lines)} lines → {a.out}")


if __name__ == "__main__":
    main()
