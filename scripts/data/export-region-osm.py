"""
Rayonların OSM məlumatı → scripts/data/regions/<rayon>.json (import-houses-auto.js üçün).
Hər fayl: rayonun HƏQİQİ sərhədi (OSM admin_level=6), içindəki kəndlər, adlı və adsız yollar, binalar.

  pip install osmium shapely
  python scripts/data/export-region-osm.py azerbaijan.osm.pbf scripts/data/regions            (bütün rayonlar)
  python scripts/data/export-region-osm.py azerbaijan.osm.pbf scripts/data/regions Qax Zaqatala   (yalnız bunlar)
"""
import json, os, re, sys, unicodedata
import osmium
from shapely import wkb as swkb
from shapely.geometry import Point, LineString, mapping
from shapely.prepared import prep

ROADS = {'primary','secondary','tertiary','residential','unclassified','living_street','service','track','trunk','pedestrian'}
PLACES = ('city','town','village','hamlet','suburb','neighbourhood','isolated_dwelling')

def short(name):
    # "Şəki İnzibati Ərazisi" (şəhər) → "Şəki şəhəri"; "Şəki rayonu" → "Şəki" — ikisi ayrı fayldır
    for suf in (' İnzibati Ərazisi', ' inzibati ərazisi'):
        if name.endswith(suf): return name[:-len(suf)] + ' şəhəri'
    for suf in (' rayonu', ' Rayonu'):
        if name.endswith(suf): return name[:-len(suf)]
    return name

# Yalnız Azərbaycan (latın) adları: sərhəd kənarındakı qonşu ölkə ərazilərini (məs. erməni adı) atır
AZ_NAME = re.compile(r"^[A-Za-zƏəIıİiÖöÜüŞşÇçĞğ' .-]+$")

def slug(name):
    s = name.lower().translate(str.maketrans('əıöüşçğİ', 'eioüscgi'.replace('ü','u')))
    s = unicodedata.normalize('NFKD', s).encode('ascii','ignore').decode()
    return re.sub(r'[^a-z0-9]+','-',s).strip('-')

pbf, outdir = sys.argv[1], sys.argv[2]
wanted = set(a.lower() for a in sys.argv[3:])
os.makedirs(outdir, exist_ok=True)
wkbf = osmium.geom.WKBFactory()

class Areas(osmium.SimpleHandler):
    def __init__(s): super().__init__(); s.d = {}
    def area(s, a):
        t = a.tags
        if t.get('boundary') == 'administrative' and t.get('admin_level') == '6' and 'name' in t:
            n = short(t['name'])
            if not AZ_NAME.match(n): return
            if wanted and n.lower() not in wanted: return
            try: g = swkb.loads(wkbf.create_multipolygon(a), hex=True)
            except Exception: return
            if n not in s.d or g.area > s.d[n].area: s.d[n] = g
A = Areas(); A.apply_file(pbf, locations=True)
if not A.d: sys.exit('Rayon tapılmadı: ' + ', '.join(sys.argv[3:]))
regions = {n: {'geom': g, 'prep': prep(g), 'bbox': g.bounds, 'places': [], 'streets': {}, 'unnamed': [], 'buildings': []} for n, g in A.d.items()}
print(len(regions), 'rayon:', ', '.join(sorted(regions)))

def regions_for_bbox(b):
    for n, r in regions.items():
        x0, y0, x1, y1 = r['bbox']
        if b[2] >= x0 and b[0] <= x1 and b[3] >= y0 and b[1] <= y1: yield n, r

class Data(osmium.SimpleHandler):
    def node(s, n):
        t = n.tags
        if t.get('place') in PLACES and 'name' in t:
            p = Point(n.location.lon, n.location.lat)
            for name, r in regions_for_bbox((p.x, p.y, p.x, p.y)):
                if r['prep'].contains(p):
                    r['places'].append({'name': t['name'], 'type': t['place'], 'lon': round(p.x, 6), 'lat': round(p.y, 6)})
    def way(s, w):
        t = w.tags
        road = t.get('highway') in ROADS
        bld = 'building' in t
        if not (road or bld): return
        try: pts = [(round(nd.lon, 6), round(nd.lat, 6)) for nd in w.nodes]
        except Exception: return
        if len(pts) < 2: return
        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
        b = (min(xs), min(ys), max(xs), max(ys))
        for name, r in regions_for_bbox(b):
            if road:
                if not r['prep'].intersects(LineString(pts)): continue
                if 'name' in t: r['streets'].setdefault(t['name'], []).append(pts)
                else: r['unnamed'].append(pts)
            elif len(pts) >= 4 and r['prep'].contains(Point(sum(xs) / len(xs), sum(ys) / len(ys))):
                r['buildings'].append({'osmId': 'w%d' % w.id, 'ring': pts, 'type': t['building'], 'name': t.get('name'),
                                       'housenumber': t.get('addr:housenumber'), 'street': t.get('addr:street')})
Data().apply_file(pbf, locations=True)

for name, r in sorted(regions.items()):
    g = r['geom'].simplify(0.0003)
    out = {'district': name, 'bbox': [round(v, 6) for v in r['bbox']], 'area': mapping(g),
           'places': r['places'], 'streets': [{'name': k, 'lines': v} for k, v in r['streets'].items()],
           'unnamedRoads': r['unnamed'], 'buildings': r['buildings'], 'attribution': '© OpenStreetMap contributors (ODbL)'}
    f = os.path.join(outdir, slug(name) + '.json')
    with open(f, 'w') as fh: json.dump(out, fh, ensure_ascii=False, separators=(',', ':'))
    print(f'{name:28s} kənd {len(r["places"]):4d}  küçə {len(r["streets"]):5d}  bina {len(r["buildings"]):6d}  → {f}')
