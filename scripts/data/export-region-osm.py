"""
Rayonun OSM məlumatı → scripts/data/<rayon>-osm.json (import-houses-auto.js üçün).
  pip install osmium
  python export-region-osm.py azerbaijan.osm.pbf zaqatala-osm.json 46.45 41.48 46.95 41.80
  (son 4 rəqəm: rayonun sərhəd qutusu — qərb cənub şərq şimal; https://bboxfinder.com ilə tapmaq olar)
"""
import osmium, json, sys, collections
B=tuple(map(float,sys.argv[3:7])) if len(sys.argv)>=7 else (46.45,41.48,46.95,41.80)
inb=lambda lon,lat: B[0]<=lon<=B[2] and B[1]<=lat<=B[3]
ROADS={'primary','secondary','tertiary','residential','unclassified','living_street','service','track','trunk','pedestrian'}
class H(osmium.SimpleHandler):
    def __init__(s):
        super().__init__(); s.places=[]; s.streets=collections.defaultdict(list); s.unnamed=[]; s.buildings=[]
    def node(s,n):
        t=n.tags
        if 'place' in t and t['place'] in ('town','village','hamlet','suburb','neighbourhood','isolated_dwelling') and 'name' in t and inb(n.location.lon,n.location.lat):
            s.places.append({'name':t['name'],'type':t['place'],'lon':round(n.location.lon,6),'lat':round(n.location.lat,6)})
    def way(s,w):
        t=w.tags
        try: pts=[(round(nd.lon,6),round(nd.lat,6)) for nd in w.nodes]
        except Exception: return
        if not pts or not any(inb(*p) for p in pts): return
        if t.get('highway') in ROADS:
            if 'name' in t: s.streets[t['name']].append(pts)
            else: s.unnamed.append(pts)
        if 'building' in t and len(pts)>=4:
            s.buildings.append({'osmId':'w%d'%w.id,'ring':pts,'type':t['building'],'name':t.get('name'),'housenumber':t.get('addr:housenumber'),'street':t.get('addr:street')})
h=H(); h.apply_file(sys.argv[1],locations=True)
out={'bbox':B,'places':h.places,'streets':[{'name':k,'lines':v} for k,v in h.streets.items()],'unnamedRoads':h.unnamed,'buildings':h.buildings,
     'attribution':'© OpenStreetMap contributors (ODbL)'}
json.dump(out,open(sys.argv[2],'w'),ensure_ascii=False,separators=(',',':'))
print(len(h.places),'places',len(h.streets),'named streets',len(h.unnamed),'unnamed roads',len(h.buildings),'buildings')
