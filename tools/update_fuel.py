"""日本全国の給油所データを OpenStreetMap から取り出し、アプリに同梱する形に分けて保存する。

使い方（プロジェクトのフォルダで）:
    python tools/update_fuel.py

出力:
    data/fuel/index.json        … ファイルの一覧と作成日
    data/fuel/<緯度>_<経度>.json … 緯度・経度 1 度ごとの給油所
        各要素は [緯度, 経度, 名前, ブランド, 24時間営業(1/0), セルフ(1=セルフ, 0=フル, null=不明)]

データは OpenStreetMap（ODbL ライセンス）由来。
"""

import json
import math
import sys
import time
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]

QUERY = """
[out:json][timeout:600];
area["ISO3166-1"="JP"][admin_level=2]->.jp;
nwr["amenity"="fuel"](area.jp);
out center tags;
"""

OUT_DIR = Path(__file__).resolve().parent.parent / "data" / "fuel"


def fetch():
    body = urllib.parse.urlencode({"data": QUERY}).encode()
    for attempt in range(3):
        for url in SERVERS:
            print(f"取得中: {url}", flush=True)
            try:
                req = urllib.request.Request(url, data=body, headers={"User-Agent": "bike-map-fuel-updater"})
                with urllib.request.urlopen(req, timeout=700) as res:
                    data = json.loads(res.read())
                elements = data.get("elements")
                if elements:
                    print(f"  → {len(elements)} 件", flush=True)
                    return elements
                print("  → 空の結果", flush=True)
            except Exception as e:  # 混雑・時間切れなどは次のサーバーへ
                print(f"  → 失敗: {e}", flush=True)
        time.sleep(30)
    sys.exit("どのサーバーからも取得できませんでした。時間をおいて再実行してください。")


def compact(el):
    lat = el.get("lat") or el.get("center", {}).get("lat")
    lon = el.get("lon") or el.get("center", {}).get("lon")
    if lat is None or lon is None:
        return None
    t = el.get("tags", {})
    name = t.get("name:ja") or t.get("name") or ""
    brand = t.get("brand:ja") or t.get("brand") or ""
    is24 = 1 if t.get("opening_hours") == "24/7" else 0
    self_service = {"yes": 1, "no": 0}.get(t.get("self_service"))
    return [round(lat, 5), round(lon, 5), name, brand if brand != name else "", is24, self_service]


def main():
    elements = fetch()
    tiles = {}
    for el in elements:
        row = compact(el)
        if not row:
            continue
        key = f"{math.floor(row[0])}_{math.floor(row[1])}"
        tiles.setdefault(key, []).append(row)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DIR.glob("*.json"):
        old.unlink()
    for key, rows in tiles.items():
        (OUT_DIR / f"{key}.json").write_text(
            json.dumps(rows, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    index = {
        "updated": date.today().isoformat(),
        "count": sum(len(r) for r in tiles.values()),
        "tiles": sorted(tiles),
    }
    (OUT_DIR / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
    print(f"保存しました: {index['count']} 件 / {len(tiles)} ファイル → {OUT_DIR}")


if __name__ == "__main__":
    main()
