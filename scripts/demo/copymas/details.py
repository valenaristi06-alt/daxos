"""Lee la ficha pública de cada producto (código, garantía, descripción) y la guarda en detalles.json."""
import json, re, sys, time, subprocess
from concurrent.futures import ThreadPoolExecutor
from bs4 import BeautifulSoup

BASE = 'https://www.copymas.com.uy'


def get(url):
    for i in range(3):
        r = subprocess.run(['curl', '-s', '--max-time', '25', url], capture_output=True)
        if r.returncode == 0 and r.stdout:
            return r.stdout.decode('cp1252', 'replace')
        time.sleep(1 + i)
    return ''


def detail(href):
    html = get(BASE + href)
    if not html:
        return href, {'error': True}
    soup = BeautifulSoup(html, 'lxml')
    for t in soup(['script', 'style']):
        t.decompose()
    data = {}
    for tr in soup.select('tr'):
        cells = [' '.join(c.get_text(' ').split()) for c in tr.select('td,th')]
        if len(cells) >= 2 and cells[0] in ('Código', 'Código EAN', 'Garantía', 'Marca', 'Modelo', 'Color', 'Medidas', 'Peso', 'Material', 'Edad', 'Capacidad', 'Potencia'):
            data[cells[0]] = cells[1]
    desc_el = None
    for h in soup.find_all(string=re.compile(r'^\s*Descripción\s*$')):
        desc_el = h.find_parent()
        break
    desc = ''
    if desc_el is not None:
        nxt = desc_el.find_next_sibling()
        if nxt is not None:
            desc = ' '.join(nxt.get_text(' ').split())
    if not desc:
        txt = ' '.join(soup.get_text(' ').split())
        m = re.search(r'Descripción (.*?) Datos avanzados', txt)
        desc = m.group(1) if m else ''
    data['desc'] = desc[:1500]
    data['wa'] = 'Consulta por WhatsApp' in html
    return href, data


if __name__ == '__main__':
    P = json.load(open('productos2.json'))
    hrefs = sorted({p['href'] for p in P if p['href']})
    out = {}
    with ThreadPoolExecutor(4) as ex:
        for i, (h, d) in enumerate(ex.map(detail, hrefs)):
            out[h] = d
            if i % 200 == 0:
                print(i, file=sys.stderr, flush=True)
    json.dump(out, open('detalles.json', 'w'), ensure_ascii=False)
    print('listo', len(out), 'errores', sum(1 for d in out.values() if d.get('error')), file=sys.stderr)
