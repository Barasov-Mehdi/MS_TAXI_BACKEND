import json, os, sys
base = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'results')
for label in sys.argv[1:]:
    d = json.load(open(os.path.join(base, f'{label}.json')))
    print('==', label, d['config'])
    print(' sayğaclar', d['counters'])
    print(' xətalar  ', d['errors'] or 'yoxdur')
    for k, v in d['latencyMs'].items():
        print('  %-36s n=%-6d p50=%-6d p95=%-6d p99=%-6d' % (k, v['n'], v['p50'], v['p95'], v['p99']))
