"""匯入臺北市公園設施資料（兒童遊戲場），再用 OpenStreetMap 的遊戲場補上官方資料沒有的（例如水利處管的河濱公園），
產生 data/seed/tpe/（decisions D20、D21，規則見 scripts/sources/pkl.py、scripts/sources/osm_playgrounds.py）。

  python3 scripts/import_pkl.py

輸入：data/raw/tpe/pkl-arcade.json、data/raw/tpe/manual-names.tsv（用地編號名稱的人工命名，鍵是編號）、
      osm.json、osm-institutions.json（fetch_osm_city.py tpe、fetch_osm_institutions.py tpe）、
      osm-manual-names.tsv（OSM 遊戲場的人工命名或排除，鍵是 OSM）、data/raw/osm-city-bounds.json（範圍檢查）、
      research.json、osm-parks.json（有的話：人工查證的遊具與設施，只補未知的項目；市府遊戲場網站列出、
      OSM 只畫了公園的遊戲場，sources/research.py）
輸出：data/seed/tpe/places.json、places.csv；data/review/tpe/ 的 odd-names、out-of-bounds、districts-unknown（官方資料），
      unnamed、named-suspicious、merged、excluded、excluded-institution、osm-covered、osm-near-official（OSM 遊戲場）（CSV）
不連網路，同樣的輸入一定產生同樣的輸出（check_seed_hash.py）。
"""
import re
from pathlib import Path

from lib.attrs import attr_keys, blank_attrs
from lib.io import read_json, write_csv, write_json
from lib.labels import labels_json
from sources import hccg, pkl, research, tycg
from sources import osm_playgrounds as osm

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data/raw/tpe"
CSV_BASE = ["id", "name", "district", "lat", "lng", "size", "stay", "age_min", "age_max", "fee", "status"]
OSM_URL = "https://www.openstreetmap.org/{}/{}"
KINDS = {"n": "node", "w": "way", "r": "relation"}
# 不像公共遊戲場、先等人工確認的 OSM 遊戲場：建築物裡的（多半是室內、私人社區），或名稱是幼兒園、親子館
NOT_PUBLIC = re.compile(r"幼兒園|親子館")


def link(ref):
    return OSM_URL.format(KINDS[ref[0]], ref[1:])


def officials_for_osm(kept, osm_parks):
    """OSM 遊戲場要比對的既有場地：公園處的場地（座標不是來自 OSM，依名稱與距離比對），
    以及 research.json 的 parks（已經上線的 tpe-osm-<公園>，在那個 OSM 公園範圍內的遊戲場就算涵蓋，D12 場地 id 不改）"""
    out = [{"id": f"tpe-pkl-{park['no']:03d}", "name": name, "lat": lat, "lng": lng, "osm": None}
           for park, name, _, lat, lng in kept]
    for ref, p in sorted(((osm_parks or {}).get("parks") or {}).items()):
        out.append({"id": f"{pkl.CITY}-osm-{ref}", "name": p.get("name", ""), "lat": p["lat"], "lng": p["lng"],
                    "osm": ref})
    return out


def hold_not_public(groups, names):
    """回傳 (上地圖的, 先不上地圖的)：building=yes 或名稱有幼兒園、親子館的；人工命名表有這處的照人工決定"""
    def held(g):
        members = g["members"]
        if any(m["ref"] in names for m in members):
            return False
        return any(m.get("tags", {}).get("building") == "yes" or NOT_PUBLIC.search(m.get("tags", {}).get("name", ""))
                   for m in members)
    return [g for g in groups if not held(g)], [g for g in groups if held(g)]


def osm_extra(playgrounds, inside, officials, names, keys):
    """OSM 遊戲場 → (補充的場地, review 用的中間結果)；流程同 import_tnn.py"""
    kept, in_institution = osm.split_institutions(playgrounds, inside)
    extra, covered, near = tycg.split_osm(kept, officials, names)
    groups, unnamed, excluded = osm.group_playgrounds(extra, names)
    groups, held = osm.hold_suspicious(groups, names, strict=True)
    groups, not_public = hold_not_public(groups, names)
    held = held + not_public
    places = osm.to_places(groups, pkl.CITY, keys)
    return places, {"in_institution": in_institution, "covered": covered, "near": near, "groups": groups,
                    "unnamed": unnamed, "excluded": excluded, "held": held}


def main():
    data = read_json(RAW / "pkl-arcade.json")
    fetched = data["fetched"]
    parks = pkl.group_parks(data["records"])
    manual = pkl.load_manual(RAW / "manual-names.tsv", {str(p["no"]) for p in parks})
    west, south, east, north = read_json(ROOT / "data/raw/osm-city-bounds.json")["cities"]["tpe"]["bbox"]
    labels = labels_json()
    keys = attr_keys(labels)

    review = {"odd-names": [], "out-of-bounds": [], "districts-unknown": []}
    kept = []
    for park in parks:
        no = str(park["no"])
        dist = pkl.district(park["district_raw"])
        lat, lng = pkl.coordinate(park)
        name = manual.get(no) or park["name"]
        if dist is None:
            review["districts-unknown"].append([no, park["name"], park["district_raw"]])
        elif pkl.ODD_NAME.match(name):
            review["odd-names"].append([no, park["name"], dist, round(lat, 7), round(lng, 7),
                                        "確認後在 manual-names.tsv 填名稱"])
        elif not (west <= lng <= east and south <= lat <= north):
            review["out-of-bounds"].append([no, park["name"], dist, round(lat, 7), round(lng, 7)])
        else:
            kept.append((park, name, dist, lat, lng))

    count = {}
    for _, name, _, _, _ in kept:
        count[name] = count.get(name, 0) + 1
    places = []
    for park, name, dist, lat, lng in kept:
        total = pkl.totals(park)
        attrs = blank_attrs(keys)
        for k, note in pkl.map_counts(total).items():
            attrs[k] = {"v": "y", "src": pkl.SOURCE_ID, "note": note, "at": fetched}
        stay, size = hccg.estimate(pkl.items_present(total))
        places.append(dict(
            id=f"tpe-pkl-{park['no']:03d}", name=f"{name}（{dist}）" if count[name] > 1 else name,
            district=dist, address=None, lat=round(lat, 7), lng=round(lng, 7),
            size=size, stay=stay, stay_src="est", age_min=None, age_max=None,
            # 資料沒有收費、開放時間、生活機能、停車：未知，不推測
            fee=None, indoor=False, hours=None, surface=None, status="open",
            summary=pkl.summary(park, total), attrs=attrs,
            parking={"type": "u", "fee": "u", "spaces": None, "src": None, "note": None, "at": None},
            source_coords="臺北市公園設施資料（TWD97 二度分帶，轉換為 WGS84）",
            official_ref=[{"pkl_no": park["no"], "name": park["name"], "district": park["district_raw"],
                           "areas": len(park["areas"])}],
            area_ha=None, city=pkl.CITY,
        ))

    # OSM 遊戲場：學校／機關內的先排除，既有場地已涵蓋的不重複建立（規則見 tycg.split_osm）
    parks_path = RAW / "osm-parks.json"
    osm_parks = read_json(parks_path) if parks_path.exists() else None
    playgrounds = read_json(RAW / "osm.json")["playgrounds"]
    names = osm.load_manual(RAW / "osm-manual-names.tsv", {p["ref"] for p in playgrounds})
    inside = osm.load_institutions(RAW / "osm-institutions.json", RAW / "osm.json")
    osm_places, r = osm_extra(playgrounds, inside, officials_for_osm(kept, osm_parks), names, keys)
    taken = {p["name"] for p in places}
    for p in osm_places:
        if p["name"] in taken:  # 跟官方場地同名、但不是同一處（不同公園）：加上行政區
            p["name"] = f"{p['name']}（{p['district'] or '行政區未知'}）"
    places += osm_places

    sources = {**pkl.SOURCES, **osm.SOURCES, "est": {"label": "依面積與設施推估", "url": None, "kind": "estimate"}}
    research_path = RAW / "research.json"
    if research_path.exists():  # 人工查證的遊具與設施，只補未知的項目（sources/research.py）
        sources.update(research.apply(read_json(research_path), places, keys, pkl.CITY, osm_parks))
    seed = {"version": "0.2", "city": "臺北市", "generated": fetched, "sources": sources,
            "labels": labels, "places": places}
    seed_dir = ROOT / "data/seed/tpe"
    seed_dir.mkdir(parents=True, exist_ok=True)
    write_json(seed_dir / "places.json", seed)
    write_csv(seed_dir / "places.csv", CSV_BASE + keys + ["parking_type", "parking_fee", "parking_spaces"],
              [[p[k] for k in CSV_BASE] + [p["attrs"][k]["v"] for k in keys]
               + [p["parking"]["type"], p["parking"]["fee"], p["parking"]["spaces"] or ""] for p in places])

    out = ROOT / "data/review/tpe"
    out.mkdir(parents=True, exist_ok=True)
    heads = {
        "odd-names": ["編號", "名稱", "行政區", "緯度", "經度", "處理方式"],
        "out-of-bounds": ["編號", "名稱", "行政區", "緯度", "經度"],
        "districts-unknown": ["編號", "名稱", "行政區（原文）"],
    }
    for name, rows in review.items():
        write_csv(out / f"{name}.csv", heads[name], rows)
    write_csv(out / "unnamed.csv", ["OSM", "行政區", "緯度", "經度", "OSM 連結", "處理方式"],
              [[p["ref"], osm.district_of(p) or "", p["lat"], p["lng"], link(p["ref"]),
                "確認後在 osm-manual-names.tsv 填名稱或「（排除）」"] for p in r["unnamed"]])
    write_csv(out / "named-suspicious.csv", osm.SUSPICIOUS_COLUMNS, osm.suspicious_rows(r["held"], link, "osm-manual-names.tsv"))
    write_csv(out / "merged.csv", ["場地 id", "名稱", "合併的 OSM 遊戲場", "各遊戲場自己的名稱"],
              [[p["id"], p["name"], p["official_ref"][0]["osm"],
                "、".join(m["tags"].get("name", "") for m in g["members"] if m["tags"].get("name"))]
               for p, g in zip(osm_places, sorted(r["groups"], key=lambda g: osm.ref_key(g["members"][0]["ref"])))
               if len(g["members"]) > 1])
    write_csv(out / "excluded.csv", ["OSM", "行政區", "OSM 連結"],
              [[p["ref"], osm.district_of(p) or "", link(p["ref"])] for p in r["excluded"]])
    write_csv(out / "excluded-institution.csv", ["OSM", "行政區", "所在的學校／機關", "OSM 連結"],
              [[p["ref"], osm.district_of(p) or "", osm.institution_label(at), link(p["ref"])]
               for p, at in r["in_institution"]])
    write_csv(out / "osm-covered.csv", ["OSM", "所在公園", "官方場地 id", "官方場地", "依據", "OSM 連結"],
              [[p["ref"], "、".join(x["name"] for x in p["parks"]), o["id"], o["name"], why, link(p["ref"])]
               for p, o, why in r["covered"]])
    write_csv(out / "osm-near-official.csv",
              ["OSM", "所在公園", "OSM 名稱", "官方場地 id", "官方場地", "距離", "OSM 連結", "處理方式"],
              [[p["ref"], "、".join(x["name"] for x in p["parks"]), p["tags"].get("name", ""), o["id"], o["name"],
                dist, link(p["ref"]), "同一處就在 osm-manual-names.tsv 填「（排除）」，不同處就填名稱"]
               for p, o, dist in r["near"]])

    areas = sum(len(p["areas"]) for p in parks)
    print(f"臺北市：原始 {len(data['records'])} 列｜去重後遊戲區 {areas}｜公園 {len(parks)}"
          f"｜官方上地圖 {len(places) - len(osm_places)}"
          f"｜用地編號名稱 {len(review['odd-names'])}｜範圍外 {len(review['out-of-bounds'])}"
          f"｜行政區對不到 {len(review['districts-unknown'])}")
    print(f"  OSM 遊戲場 {len(playgrounds)}：學校／機關內 {len(r['in_institution'])}｜已涵蓋 {len(r['covered'])}"
          f"｜待判斷 {len(r['near'])}｜補充場地 {len(osm_places)}｜沒有名稱 {len(r['unnamed'])}"
          f"｜名稱可疑 {len(r['held'])}｜排除 {len(r['excluded'])}")
    print(f"  上地圖合計 {len(places)}")


if __name__ == "__main__":
    main()
