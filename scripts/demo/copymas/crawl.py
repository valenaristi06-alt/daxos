"""Recorre el catálogo público de copymas.com.uy y guarda cada producto publicado
(nombre, marca, categoría, precio, moneda, precio antes, agotado) en productos.json.
Solo lee páginas públicas, con pocas conexiones a la vez."""
import json, re, sys, time, subprocess
from concurrent.futures import ThreadPoolExecutor
from bs4 import BeautifulSoup

BASE = 'https://www.copymas.com.uy'
OUT = sys.argv[1] if len(sys.argv) > 1 else 'productos.json'


def get(url):
    for i in range(3):
        r = subprocess.run(['curl', '-s', '--max-time', '25', url], capture_output=True)
        if r.returncode == 0 and r.stdout:
            return r.stdout.decode('cp1252', 'replace')
        time.sleep(1 + i)
    return ''


def subcats():
    soup = BeautifulSoup(get(BASE + '/categorias/'), 'lxml')
    out, cat = [], None
    for a in soup.select('main a[href]'):
        h = a.get('href', '')
        t = ' '.join(a.get_text().split())
        if 'productos.php?path=' in h:
            out.append({'h': h, 'sub': t, 'cat': cat})
        elif h and not h.startswith(('javascript', 'http', '#', 'tel:')) and t and t.upper() == t:
            cat = t
    return out


def parse(html):
    soup = BeautifulSoup(html, 'lxml')
    items = []
    for a in soup.select('main article.prod_item'):
        h2 = a.select_one('h2 a')
        name = ' '.join((a.select_one('h2 span') or a.select_one('h2')).get_text().split())
        pa = a.select_one('.precio_antes')
        antes = None
        if pa is not None and not re.search(r'display:\s*none', pa.get('style', '')):
            antes = (a.select_one('.antes') or pa).get_text().strip()
        price = a.select_one('[itemprop=price]')
        cur = a.select_one('meta[itemprop=priceCurrency]')
        esp = a.select_one('.especiales')
        desc = a.select_one('.descuento_especial_f')
        brand = a.select_one('.u')
        items.append({
            'name': name,
            'brand': brand.get_text().strip() if brand else None,
            'href': h2.get('href') if h2 else None,
            'agotado': 'prod_sin_stock' in (a.get('class') or []),
            'cur': cur.get('content') if cur else None,
            'price': price.get('content') if price else None,
            'antes': antes,
            'esp': ' '.join(esp.get_text().split()) if esp else '',
            'desc': ' '.join(desc.get_text().split()) if desc else '',
        })
    return items


def crawl_sub(sc):
    seen, out = set(), []
    for p in range(60):
        items = parse(get(BASE + sc['h'] + f'&order=2&mo=1&pagina={p}'))
        fresh = [i for i in items if i['href'] not in seen]
        if not fresh:
            break
        for i in fresh:
            seen.add(i['href'])
            out.append({**i, 'cat': sc['cat'], 'sub': sc['sub']})
        if len(items) < 20:
            break
    return out


if __name__ == '__main__':
    scs = subcats()
    print('subcategorias', len(scs), file=sys.stderr)
    allp = []
    with ThreadPoolExecutor(4) as ex:
        for i, res in enumerate(ex.map(crawl_sub, scs)):
            allp.extend(res)
            if i % 20 == 0:
                print(i, len(allp), file=sys.stderr)
    json.dump(allp, open(OUT, 'w'), ensure_ascii=False, indent=0)
    print('productos', len(allp), 'unicos', len({p['href'] for p in allp}), file=sys.stderr)
