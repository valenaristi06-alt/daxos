# Relevar de nuevo el catálogo de Copymas

Lee solo páginas públicas de www.copymas.com.uy, con 4 conexiones a la vez.

```
cd scripts/demo/copymas
python3 crawl.py productos2.json        # listado: nombre, precio, moneda, stock, etiquetas
python3 details.py                      # ficha de cada producto: código y garantía
python3 build_catalog.py ../../../src/demo-data/copymas-catalogo.json
```

Después: cambiar `RELEVADO` en `src/demo-data/copymas.js`, correr
`node scripts/test-demo-copymas.js` y publicar. Al arrancar, el servidor ve que los datos
cambiaron y actualiza la demo (mismo link).
