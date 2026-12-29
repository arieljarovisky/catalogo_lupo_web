# Catálogo Lupo B2B

Catálogo mayorista con usuarios, listas de precios y panel de administración.

## Cómo iniciarlo

```
npm install
npm start
```

## Base de datos: Postgres

La app guarda usuarios, listas de precios, ajustes de productos y configuración en **Postgres**
cuando existe la variable `DATABASE_URL` (o `POSTGRES_URL`, la que crea Vercel).

Tablas (se crean solas al arrancar): `users`, `price_lists`, `prices`, `product_meta`, `app_kv`.

### Configurarla en Vercel (gratis con Neon)

1. Vercel → proyecto → **Storage** → **Create Database** → **Neon (Postgres)** → plan Free → conectar al proyecto.
   Eso agrega `DATABASE_URL`/`POSTGRES_URL` a las variables de entorno.
2. Redeploy. En el primer arranque, si la base está vacía, se copia sola desde el `db.json`
   de la rama `data` (si sigue estando `GITHUB_TOKEN`) o desde el `db.json` del repo.
3. Verificá en `/api/health` que diga `"persistencia": "postgres"`.

Migración manual (opcional): `DATABASE_URL=... node scripts/migrate-to-postgres.js` (`--force` para pisar).

Sin `DATABASE_URL` todo sigue funcionando como antes (db.json local o en la rama `data` con `GITHUB_TOKEN`).

## Catálogo público, precios con usuario

- `/` lo ve cualquiera, sin login. Los visitantes ven productos, fotos, talles y colores, pero **no precios**
  (el servidor no los manda) y no pueden armar pedidos.
- Para ver precios, el cliente pide acceso por WhatsApp (botón "Pedir acceso") y el admin le crea un usuario
  en `/admin` con su lista de precios.
- `/admin` y `/brasil` siguen siendo solo para administradores.

## Alta automática desde el formulario de lupo.ar

El formulario de lupo.ar/mayorista manda a `POST /api/solicitud-mayorista` (en vez de FormSubmit), con los mismos
campos (`Nombre_y_apellido`, `Local_o_Instagram`, `WhatsApp`, `email`, `Provincia`, `Líneas_de_interés`).
El catálogo crea el usuario cliente al instante (CABA y Buenos Aires → lista AMBA, resto → lista Interior, las de
`/admin` → WhatsApp), lo deja logueado y le muestra usuario y contraseña. Si en `/admin` → WhatsApp hay un
"Email para avisos", llega un mail con cada solicitud y al cliente sus datos por mail (vía FormSubmit).
Anti-spam: campo trampa `_honey`, validación de WhatsApp/email/provincia, 5 solicitudes por hora por IP,
máximo 30 altas por hora, y no se pisa un usuario existente con el mismo WhatsApp o email.
También acepta JSON (`fetch`) y responde `{ ok, username, password, url }`; CORS habilitado para lupo.ar.

## Dominio: catalogo.lupo.ar

1. Vercel → proyecto → **Settings → Domains** → agregar `catalogo.lupo.ar`.
2. En el DNS de lupo.ar, crear un registro `CNAME` `catalogo` → `cname.vercel-dns.com` (o el valor que muestre Vercel).
3. Variable de entorno `PUBLIC_BASE_URL=https://catalogo.lupo.ar` para que los links de pedidos usen ese dominio.

## Accesos iniciales

- Administrador: `admin` / `admin123`
- Cliente demo: `cliente` / `cliente123`

## Stock (desde LupoHub)

- El stock **solo se manda con sesión iniciada**. Los administradores siempre lo ven; cada cliente solo si
  en `/admin` → Usuarios tiene tildado **"Puede ver stock"** (por defecto no).
- Cada producto muestra stock salvo que en su editor se destilde **"Mostrar stock de este producto"**.
- Con `LUPOHUB_API_URL` (URL del backend de LupoHub en Railway) y `LUPOHUB_API_KEY` (igual a
  `CATALOG_STOCK_API_KEY` en LupoHub) el stock se lee de LupoHub cada minuto y se cruza por
  código de artículo, color y talle. Los productos que no se encuentran usan el stock cargado a mano.
  En `/admin` (pestaña Argentina) aparece cuántos productos se encontraron y cuáles no.

## Pedidos a LupoHub

- Con las mismas variables (`LUPOHUB_API_URL` y `LUPOHUB_API_KEY`), cada pedido que el cliente manda por
  WhatsApp también se carga en LupoHub (`POST /api/catalog-orders`) en estado **Pendiente confirmación admin**.
- Las líneas se cruzan con las variantes de LupoHub igual que el stock (código, color y talle). Las que no
  se encuentran no entran al pedido de LupoHub y quedan en el log; el Excel de WhatsApp sigue teniendo todo.
- El cliente se busca en LupoHub por teléfono, email o nombre; si no existe se da de alta.
- Si LupoHub falla, el pedido igual sale por WhatsApp. Para apagarlo: `LUPOHUB_ORDERS=off`.

## API del catálogo Brasil (solo lectura)

`GET /api/v1/brasil/products` devuelve en JSON los mismos productos que se ven en `/brasil`, con FOB (USD) y stock.

- Clave: en `/admin` → WhatsApp → "Clave de la API del catálogo Brasil" (o fijala con la variable `CATALOG_API_KEY`).
- Mandala en el header `x-api-key: <clave>` o `Authorization: Bearer <clave>`.
- Filtros opcionales: `catalog` (nombre exacto), `code` (empieza con), `q` (texto libre), `origin` (`brasil` o `local`).

```bash
curl -H "x-api-key: TU_CLAVE" "https://catalogo.lupo.ar/api/v1/brasil/products?origin=brasil"
```

Respuesta: `{ total, generatedAt, catalogs: [{ catalog, count }], products: [{ id, code, name, category, catalog, origin, fobUsd, stock, sizes, colors, image, images, pdf, page, description, tech, badge, ... }] }`. Las URLs de imágenes y PDF vienen absolutas.

## Subir artículos desde la Tienda Nube

En `/admin` → Argentina → **Subir desde Tienda Nube** se listan los artículos de lupo.ar. Se elige uno (o se pega su
link), se marcan los talles y colores que van y el catálogo. Se sube con las fotos de la tienda y **sin precio**.

- Lee las páginas públicas de la tienda (sitemap y ficha): no hace falta clave. Otra tienda: variable `TIENDANUBE_URL`.
- Se guardan en la base (`app_kv.storeProducts`), no en `data.js`. Volver a subir uno lo actualiza; **Eliminar** lo saca.

## Catálogos nuevos y artículos discontinuados

Cuando llega un catálogo nuevo, los artículos se extraen del PDF (scripts `extract_*.py`) a un JSON y se cargan con:

```bash
node scripts/merge-catalog.js --catalog "Medias 2026" nuevos.json --dry-run   # muestra qué cambia
node scripts/merge-catalog.js --catalog "Medias 2026" nuevos.json             # escribe data.js
```

Para los catálogos de Lupo Brasil: `python3 scripts/extract-brasil-catalog.py pdfs/<pdf> --catalog "<catálogo>" --slug <nombre>`
arma el JSON (y guarda la foto de cada artículo nuevo). Si solo se tiene el texto del PDF, `scripts/extract-brasil-text.py`
sirve para actualizar y marcar discontinuados (los nuevos quedan sin foto).

- Los que ya estaban (mismo código) se actualizan y **conservan su id**: no se pierden precios, fotos, etiquetas ni stock.
- Los nuevos se agregan y se publican solos la primera vez.
- Los que ya no vienen **no se borran**: quedan con `discontinued: true`, se ven con la marca "Discontinuado" y van al final.

En `/admin`, el editor de cada producto tiene la casilla **Discontinuado** para marcarlo o desmarcarlo a mano
(pisa lo que diga el catálogo). Buscando "discontinuado" en la lista del admin aparecen todos.
