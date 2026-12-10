"""Une el listado (productos2.json) y las fichas (detalles.json) en el catálogo de la demo:
una fila por producto, solo con datos publicados.
Campos: c sección, s subsección, n nombre, m moneda (UYU/USD), p precio, a precio antes,
x agotado, f etiquetas, k código de la web, g garantía."""
import json, re, sys

P = json.load(open('productos2.json'))
D = json.load(open('detalles.json'))
OUT = sys.argv[1]

seen, rows, skipped = set(), [], []
for p in P:
    h = p['href']
    if not h or h in seen:
        continue
    seen.add(h)
    d = D.get(h) or {}
    name = ' '.join((p['name'] or '').split())[:160]
    cur = {'$U': 'UYU', 'USD': 'USD'}.get(p['cur'])
    price = p['price'] if p['price'] not in (None, '', '0') else None
    # La web muestra la Smart Band 9 Active negra en pesos ($U 39) y las otras versiones en
    # dólares (USD 39): ese precio no se da, lo confirma el equipo.
    if price and cur == 'UYU' and re.search(r'smart band 9', name, re.I):
        price = None
    if not price:
        cur = None
    antes = p.get('antes')
    if antes in (None, '', '0') or not price:
        antes = None
    esp = p.get('esp') or ''
    flags = []
    if 'Envío gratis' in esp: flags.append('envío gratis')
    if 'Nuevo' in esp or 'Novedad' in esp: flags.append('nuevo')
    if 'Oferta' in esp: flags.append('oferta')
    code = (d.get('Código') or '').strip() or None
    gar = (d.get('Garantía') or '').strip() or None
    if gar and gar.lower() in ('0', 'no', 'sin garantía', '-'):
        gar = None
    row = {'c': p['cat'], 's': p['sub'], 'n': name, 'm': cur, 'p': price}
    if antes: row['a'] = antes
    row['x'] = bool(p['agotado'])
    if flags: row['f'] = flags
    if code: row['k'] = code
    if gar: row['g'] = gar
    rows.append(row)

# Códigos repetidos: se deja el código solo en el primero (no debería pasar).
codes = {}
for r in rows:
    if 'k' in r:
        codes.setdefault(r['k'], []).append(r)
dups = {k: v for k, v in codes.items() if len(v) > 1}
for k, v in dups.items():
    for r in v[1:]:
        del r['k']

json.dump(rows, open(OUT, 'w'), ensure_ascii=False, separators=(',', ':'))
print('filas', len(rows), 'con código', sum('k' in r for r in rows), 'con garantía', sum('g' in r for r in rows),
      'agotados', sum(r['x'] for r in rows), 'sin precio', sum(r['p'] is None for r in rows), 'códigos repetidos', len(dups), file=sys.stderr)
