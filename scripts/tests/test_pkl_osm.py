"""臺北市：公園處場地＋OSM 遊戲場補充（import_pkl.officials_for_osm、osm_extra）"""
import unittest

import import_pkl
from sources.tycg import AREA_OFFSET


def pg(ref, lat, lng, park=None, name=None, **tags):
    return {"ref": ref, "lat": lat, "lng": lng,
            "tags": {"leisure": "playground", **({"name": name} if name else {}), **tags},
            "parks": [{"area": park[0], "name": park[1]}] if park else [],
            "districts": [{"level": 8, "name": "中正區"}]}


KEPT = [({"no": 12}, "明水公園", "中山區", 25.08, 121.55)]
OSM_PARKS = {"parks": {"w318173776": {"name": "壽德公園", "leisure": "park", "lat": 25.03, "lng": 121.49,
                                      "districts": []}}}
KEYS = ["slide", "swing"]


def run(playgrounds, inside=None, names=None):
    officials = import_pkl.officials_for_osm(KEPT, OSM_PARKS)
    return import_pkl.osm_extra(playgrounds, inside or {}, officials, names or {}, KEYS)


class OfficialsTest(unittest.TestCase):
    def test_pkl_and_research_parks(self):
        o = import_pkl.officials_for_osm(KEPT, OSM_PARKS)
        self.assertEqual([(x["id"], x["name"], x["osm"]) for x in o],
                         [("tpe-pkl-012", "明水公園", None), ("tpe-osm-w318173776", "壽德公園", "w318173776")])


class OsmExtraTest(unittest.TestCase):
    def test_riverside_playground_is_added(self):
        places, r = run([pg("w1", 25.0115, 121.5281, park=(9, "古亭河濱公園"))])
        self.assertEqual([(p["id"], p["name"]) for p in places], [("tpe-osm-w1", "古亭河濱公園")])
        self.assertTrue(all(a["v"] == "u" for a in places[0]["attrs"].values()))

    def test_inside_research_park_is_covered(self):
        # 已經上線的 research 公園（tpe-osm-w318173776）：範圍內的 OSM 遊戲場不另外建立
        places, r = run([pg("n2", 25.0301, 121.4901, park=(AREA_OFFSET["w"] + 318173776, "壽德公園"))])
        self.assertEqual(places, [])
        self.assertEqual([(p["ref"], o["id"]) for p, o, _ in r["covered"]], [("n2", "tpe-osm-w318173776")])

    def test_same_name_near_pkl_is_covered(self):
        places, r = run([pg("n3", 25.081, 121.551, park=(7, "明水公園"))])
        self.assertEqual(places, [])
        self.assertEqual(r["covered"][0][2], "名稱相同")

    def test_close_but_different_name_waits_for_review(self):
        places, r = run([pg("n4", 25.0805, 121.5505, name="某某遊戲場")])
        self.assertEqual(places, [])
        self.assertEqual(r["near"][0][1]["id"], "tpe-pkl-012")

    def test_institution_is_excluded(self):
        inside = {"w5": [{"osm": "w99", "kind": "school", "name": "某國小"}]}
        places, r = run([pg("w5", 25.2, 121.6, park=(9, "某公園"))], inside=inside)
        self.assertEqual(places, [])
        self.assertEqual(len(r["in_institution"]), 1)

    def test_unnamed_goes_to_naming(self):
        places, r = run([pg("n6", 25.2, 121.6)])
        self.assertEqual(places, [])
        self.assertEqual([p["ref"] for p in r["unnamed"]], ["n6"])

    def test_not_public_waits_for_review(self):
        # 建築物裡的、幼兒園、親子館（就算在公園裡）先不上地圖，進 named-suspicious
        places, r = run([pg("w7", 25.2, 121.6, name="某某兒童遊樂場", building="yes"),
                         pg("n8", 25.3, 121.6, name="某醫院附設幼兒園遊樂場"),
                         pg("n9", 25.4, 121.6, park=(9, "某公園"), name="某某親子館")])
        self.assertEqual(places, [])
        self.assertEqual(sorted(g["members"][0]["ref"] for g in r["held"]), ["n8", "n9", "w7"])

    def test_not_public_released_by_manual_name(self):
        names = {"n8": "某幼兒園遊戲場"}
        places, r = run([pg("n8", 25.3, 121.6, name="某醫院附設幼兒園遊樂場")], names=names)
        self.assertEqual(len(places), 1)

    def test_strict_holds_odd_park_name(self):
        places, r = run([pg("n10", 25.2, 121.6, park=(9, "臺北好好看"))])
        self.assertEqual(places, [])
        self.assertEqual(len(r["held"]), 1)


if __name__ == "__main__":
    unittest.main()
