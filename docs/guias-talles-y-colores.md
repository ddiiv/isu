# Guías de talles y tarjetas de colores (web, WhatsApp y Mercado Libre)

> Documento vivo. Antes de seguir con este trabajo, **leer esto primero** y actualizar la sección "Estado" al terminar cada paso.
> Creado el 2026-11-27. El equipo está midiendo unos 65 productos por modelo y talle y cree terminar el **sábado 2026-11-28**.

## Qué pidió el dueño

1. **Datos.** El dueño manda las medidas de cada producto, por modelo y por talle, en fotos de las planillas o en un Excel ya armado. Con eso se cargan las guías de talles y cada una se asocia a sus productos.
2. **Imagen "guía de talles"**, una por producto. Es una tabla limpia y fácil de leer, estilo Excel, con:
   - el nombre del modelo (título),
   - qué se mide (filas o columnas: largo, ancho de pecho, cintura…),
   - los talles,
   - las medidas en cm.
3. **Imagen "colores"**, una por producto:
   - arriba, el título o modelo de la prenda;
   - un cuadradito por cada color que muestra la web;
   - debajo de cada cuadradito, el nombre del color.
4. **Dónde se ven:** en la web, en Mercado Libre y en el catálogo de WhatsApp. En WhatsApp, al elegir una variante de color tienen que aparecer, en este orden:
   - todas las fotos de ese color;
   - la imagen de colores disponibles;
   - la imagen de la guía de talles de esa prenda.
5. Hay que buscar la forma más viable: son unos **65 × 2 ≈ 130 imágenes**.

## Lo que ya existe (no rehacer)

| Pieza | Dónde | Notas |
|---|---|---|
| Tabla de guías | `tienda.guias_talles` (migración 0007) y `productos.guia_talles_id` | Hasta 8 medidas y 20 talles por guía. `tipo` es `adulto` o `nino`, y los talles se validan según el tipo. Nombre único. |
| Validación | `packages/shared/src/guias.ts` (`GuiaTalles`, `guiaPublica`) y `talles.ts` | Hay medidas del sistema (pecho, cintura, edad…) y medidas libres ("Ancho muslo"); las del sistema sirven para recomendar talle. |
| Importar Excel | `apps/api/src/modulos/admin/guias-excel.ts` | **Formato de fábrica: una hoja por guía**, con el nombre de la hoja como nombre de la guía. La fila 1 tiene los talles y cada fila siguiente es una medida: `44,5`, `44-46`, `-`. Es el formato al que hay que pasar las planillas. |
| Asignar guía a un producto | Backoffice → Productos (`apps/admin/src/app/(panel)/productos/…`) y `modulos/admin/talles.ts` | Ya existe. |
| Guía en la web | `apps/web/src/components/GuiaTalles.tsx` | Tabla interactiva en la ficha, con recomendación de talle. |
| Guía en WhatsApp | `feed/whatsapp.xml` → `guiaEnTexto(p.guiaTalles)` | Hoy va **como texto en la descripción**, no como imagen. |
| Fotos en WhatsApp | `itemsFeed(..., { soloFotosDelColor: true })` en `packages/shared/src/seo-datos.ts` | `image_link` más `additional_image_link` de hasta 9 fotos, solo las del color. Meta acepta hasta 10 en total. |
| Mercado Libre | **Stocker**: `stocker/back/stocker/src/services/mercadolibrePublicarService.js` | `fotosPorColor` toma las fotos del color desde la API de la tienda (`/fotos/<clave>-1200.jpg`). La guía de talles **nativa de ML** (`SIZE_GRID_ID` y `SIZE_GRID_ROW_ID`) se copia de una publicación modelo. |
| Fotos solas | isu v1.73 | La foto solo frente va primera en la grilla; en la ficha, modelo primero y solo frente y solo espalda al final. |

## Decisión técnica (la forma más viable)

**Las 130 imágenes no se diseñan ni se suben a mano: la API de isu las dibuja sola a partir de los datos.**

- `GET /fotos/guia/<slug>-<version>.jpg` dibuja la tabla con los datos de la guía asignada al producto.
- `GET /fotos/colores/<slug>-<version>.jpg` dibuja la tarjeta de colores con los colores activos que tienen variantes, igual que la web.
- `<version>` es un hash corto de los datos (guía, colores y nombre). Si cambia una medida o un color, cambia la URL, y WhatsApp y ML, que guardan las imágenes por URL, toman la nueva. Si los datos no cambian, la imagen queda en caché un tiempo largo.
- El dibujo se hace con **sharp**, que ya está instalado: las líneas y celdas van en SVG y el texto con la opción `text.fontfile` de sharp y **una fuente incluida en el repo**. Así no depende de las fuentes que tenga el contenedor de Railway, que es el riesgo principal.
- El tamaño es **1200×1500 (4:5)**, igual que las demás fotos, para que no se recorte en la galería, en WhatsApp ni en ML. Es JPG porque ML y Meta no aceptan WebP.
- **Dónde se guardan (decisión del dueño, 2026-11-27):** como **fotos generales** del producto (`tipo = 'exhibicion'`, `color_id = NULL`), porque el tope de fotos por color ya va a estar lleno.
  - Llevan `origen` `auto/colores` y `auto/guia`, así el proceso las reemplaza cuando cambian la guía, los colores o el nombre, con el mismo esquema de reemplazo por `origen` que ya usan isu-fotos y el mayorista.
  - Un producto sin guía no tiene foto de guía; uno con un solo color "Único" no tiene foto de colores.
  - La regeneración la dispara guardar la guía, asignarla, o cambiar los colores o la sincronización. También hay una pasada para todos los productos.
- **Regla nueva para las fotos generales:**
  - van **detrás de todo** en la galería: modelo, solo frente, solo espalda y al final las generales (colores y después guía);
  - **nunca son portada**: ni foto de la grilla, ni la de hover, ni la primera de la ficha, ni la imagen al compartir (OpenGraph), ni la principal en feeds o en Mercado Libre;
  - la única excepción es un producto que no tenga ninguna otra foto.

Por qué así y no con imágenes hechas a mano o con un script local:

- **Cero trabajo por producto.** Cuando llegan las medidas, se importan y las imágenes ya existen.
- **Siempre al día.** Agregar un color o corregir una medida actualiza la imagen sola.
- **Lo mismo en los tres canales**, porque la URL es la misma.
- Se descartó un script local tipo isu-fotos que suba las imágenes por `POST /v1/interno/fotos`. Funciona, pero hay que correrlo cada vez que cambia algo y las imágenes ocupan lugar en las fotos del producto.

Para los cuadraditos de color: el hex de la tienda está mal en algunos colores (por ejemplo Melang y Beish no tienen; la regla de isu-fotos es no confiar en el hex). Por eso, **si el color tiene foto solo frente, el cuadradito es un recorte del centro de esa foto**, que muestra el color y la textura reales. Si no la tiene, se usa el hex, y si tampoco hay hex, un cuadradito gris con el nombre. **Confirmado por el dueño el 2026-11-27: recorte de la foto real.**

## Cómo se ve en cada canal

- **Web (ficha):** las dos imágenes van **al final de la galería** como fotos generales, después de las fotos solo frente y solo espalda, y nunca como portada (confirmado por el dueño). Se mantiene también la guía interactiva actual, que recomienda talle.
  - Hoy el código pone las generales **primero** (`ORDER BY (tipo = 'exhibicion') DESC` en `consultas.ts`, `slugsPublicables`, `fotosDelMenu`; `p.exhibicion[0]` en `FichaProducto` y `producto/[slug]/page.tsx`; `fotosDe` en `seo-datos.ts`), así que hay que dar vuelta esa regla en todos esos lugares.
  - Ojo: las fotos de modelo de isu-fotos también son `exhibicion`, pero **con** color. La regla aplica solo a las de `color_id NULL`.
- **WhatsApp:** cada variante muestra las fotos de su color (hasta 8), luego la imagen de colores y por último la de la guía. El tope de Meta es 10 imágenes, así que se recortan fotos del color, nunca las dos imágenes finales. El texto de la guía en la descripción se puede dejar como respaldo.
  - Hoy `fotosDelColor` (en `seo-datos.ts`) usa las generales solo si el color no tiene fotos propias. Hay que cambiarlo para que las sume **siempre al final**.
- **Mercado Libre (Stocker):** `fotosPorColor` tiene la misma regla (usa las generales solo si no hay fotos del color). Hay que cambiarla para que sume las generales al final, respetando `maxFotos` de la categoría.
  - **Es un cambio en Stocker, fuera del permiso actual**: lo tiene que aprobar el dueño.
  - Atención: ML pide guía de talles **nativa** en ropa. La imagen ayuda, pero no reemplaza esa guía. Más adelante se puede crear la guía nativa por API (`/catalog/charts`) con los mismos datos; es una fase aparte y opcional.
  - Revisar que ML no rechace imágenes con texto (no es la foto principal, así que en principio está permitido).

## Cómo llegan los datos

1. El dueño manda **fotos de las planillas** o **un Excel**, por modelo.
2. Se pasan al **formato de fábrica** (una hoja por guía, como en `guias-excel.ts`). Si llegan fotos, se transcriben y **el dueño revisa la transcripción** antes de importarla, porque la letra a mano se puede leer mal.
3. Se importa por el **backoffice** (importar Excel de guías), que ya valida talles y valores.
4. Se asigna cada guía a sus productos. Si varios productos comparten molde, comparten la guía.
5. Control automático: **cada talle con stock del producto tiene que tener fila en su guía**. Se arma la lista de faltantes y no se publica nada sin revisarla.
6. Se arma una **hoja de contactos** con las 130 imágenes para que el dueño las apruebe antes de publicarlas.

Se puede preparar ya una **plantilla Excel** con una hoja por modelo, que lleve el nombre y los talles que ya figuran en la tienda, para que el equipo la complete en el formato correcto y no haga falta transcribir.

## Plan de acción y equipo

Roles, según lo que pidió el dueño:
- **Opus**: orquesta, decide y revisa (esta sesión).
- **Sonnet**: desarrolla.
- **Haiku**: tareas simples (buscar en el código, armar planillas, verificar listas).

Reglas de costo (memoria `agentes-y-tokens`):
- Cada agente lleva su `model` y su `effort` (Sonnet low/medium, Haiku low).
- **Como máximo 2 o 3 agentes a la vez.** Si un agente se corta por el límite de la sesión, el trabajo se hace inline.

### Fase 0: preparación (no necesita las medidas) · hoy

| # | Tarea | Quién |
|---|---|---|
| 0.1 | Lista de los ~65 productos con talles por producto (de la API pública), cuáles ya tienen guía y cuáles comparten molde | Haiku · `analista-datos` (low) |
| 0.2 | **Plantilla Excel** en formato de fábrica, una hoja por modelo con los talles ya puestos, en `isu/docs/plantilla-medidas.xlsx` para mandar al equipo | Haiku (low) |
| 0.3 | Prueba rápida: dibujar con sharp una tabla y una tarjeta de colores con la fuente incluida, y comprobar que el texto sale bien | Sonnet · `dev-tienda-isu` (medium) |

### Fase 1: imágenes en isu (no necesita las medidas; se prueba con guías de demo) · hoy y mañana

| # | Tarea | Quién |
|---|---|---|
| 1.1 | Dibujo de las dos imágenes, guardado como fotos generales (`origen` `auto/guia` y `auto/colores`), regeneración cuando cambian los datos y pasada para todos, con tests | Sonnet · `dev-tienda-isu` (medium) |
| 1.2 | Fotos generales al final de todo y nunca portada, en grilla, ficha, OpenGraph, menú, sitemap y feeds, con tests | Sonnet · `dev-tienda-isu` (low) |
| 1.3 | Feed de WhatsApp: fotos del color (≤8), luego colores y luego guía; tests del feed | Sonnet · `catalogo-feeds` (medium) |
| 1.4 | Revisión del cambio antes del commit | `revisor-codigo` (Sonnet low) y revisión final de Opus |

### Fase 2: datos (cuando lleguen las medidas, desde el sábado)

| # | Tarea | Quién |
|---|---|---|
| 2.1 | Transcribir las fotos de planillas al formato de fábrica, o revisar el Excel recibido | Sonnet (medium), porque necesita ver las fotos con cuidado |
| 2.2 | Control de consistencia: talles de la planilla contra talles de la tienda, valores fuera de rango, medidas repetidas | Haiku (low) |
| 2.3 | El **dueño** revisa la transcripción e importa por el backoffice. Se asignan guías a productos | Dueño (con guía de Opus) |
| 2.4 | Hoja de contactos con las ~130 imágenes para aprobar | Haiku (low) |

### Fase 3: Mercado Libre (el dueño autorizó tocar Stocker el 2026-11-27)

**Regla del dueño:** la imagen de la guía que se ve en ML tiene que mostrar **la misma información que la guía de talles nativa de ML** asociada a ese producto.

Hoy esto no se cumple, porque Stocker copia `SIZE_GRID_ID` de una publicación modelo: varios productos distintos quedan con la misma guía nativa. Para que coincidan, las dos tienen que salir de la misma fuente, que es la guía de isu.

| # | Tarea | Quién |
|---|---|---|
| 3.1 | `fotosPorColor` suma las fotos generales (colores y guía) al final, respetando `maxFotos`, con test | Sonnet · `dev-stocker-back` (medium) |
| 3.2 | **Guía nativa de ML por producto, creada o actualizada por API (`/catalog/charts`) desde la guía de isu**: mismos talles, mismas medidas, mismos cm. Se asigna a cada ítem (`SIZE_GRID_ID` y `SIZE_GRID_ROW_ID` por talle) en lugar de la que se copia del modelo. Pasa a ser obligatoria | Sonnet · `dev-stocker-back` + `integraciones` (medium); Opus revisa el mapeo |
| 3.3 | **Control de igualdad** antes de publicar o actualizar: leer la guía nativa (`leerGuia`) y compararla con la de isu. Si difieren, no se publica y se avisa qué fila o medida no coincide | Sonnet (low) |
| 3.4 | Publicaciones que ya existen: pasada para reasignar la guía nativa correcta y sumar las fotos al final | Sonnet (low), con prueba `simular` primero |

Riesgo a investigar primero (tarea 3.0, `investigador` con Sonnet low):
- ML solo acepta ciertas medidas por dominio (por ejemplo, remeras: pecho y largo).
- Si la guía de isu tiene una medida que ML no permite, la imagen para ML **no puede** mostrarla.
- Opciones: que la guía de isu use solo medidas compatibles con ML, o que la imagen que va a ML se dibuje solo con las medidas que ML aceptó.
- Esta decisión vuelve al dueño cuando se sepa qué medidas acepta ML para cada categoría.

### Fase 4: salida

- Commits: el dueño hace commit y push. Formato "Isu vX.YZ" o "Stocker vX.YZ", sin coautor.
- Después del deploy, refrescar el catálogo de WhatsApp (botón en Productos o esperar el feed horario) y revisar 2 o 3 productos en el celular.

## Decisiones pendientes del dueño

1. ~~¿Los cuadraditos de color se hacen con un recorte de la foto real o con el color plano?~~ **Recorte de la foto real** (2026-11-27).
2. ~~¿Qué va en la web?~~ **Las dos, como fotos generales, al final de todo y nunca de portada** (2026-11-27).
3. ~~¿Se puede tocar Stocker?~~ **Sí** (2026-11-27), siempre que la imagen coincida con la guía nativa de ML del producto (ver Fase 3).
4. ~~¿Las medidas llegan en Excel o en fotos?~~ **En Excel** (2026-11-27). La plantilla 0.2 es la que se les manda; la tarea 2.1 pasa a ser solo revisar el Excel, sin transcribir.
5. ~~¿Medidas que ML no acepta?~~ **Las guías de isu usan solo las medidas de ML** (2026-11-27). Las guías que ya existen y tienen otras medidas se adaptan cuando haga falta: Stocker avisa cuáles no tienen equivalente en ML y no publica esa guía hasta que se corrijan.

## Estado

- [x] 2026-11-27: documento y plan escritos.
- [x] Fase 0 (2026-11-27).
  - [x] **0.1 Lista de productos** (API pública, 2026-11-27): son **79 productos**.
    - **26 ya tienen guía**, repartidas en 11 guías: Remera Clasica ×6, Bermuda Clasica ×6, Recto Clasico Hombre ×3, Baby Tee Clasica, Buzo con Capucha y Calzas Mod 20 ×2 cada una, y Mod 18, Buzo Oversize, Bermuda Cargo, Remera Rayada Hombre y Relojero Chupin ×1 cada una.
    - **53 no tienen guía**: 7 son de niños (talles 4 a 16) y 1 es de talle único (Brillo, que no lleva guía).
    - Guías que no cubren talles que se venden:
      - Loan y Relojero: 3XL a 5XL.
      - Monaco y Raya: 3XL.
      - El "2XL" de las variantes equivale al "XXL" de las guías, así que no falta.
    - Variantes con el talle mal escrito, para corregir en Stocker:
      - Loix: "3Xl".
      - Monaco: "2xl".
      - Cloe: "UNICO" y "Unico", junto con los talles S a 2XL.
    - La lista cruda queda en la carpeta de la sesión: `fase0/productos.json`.
  - [x] **0.2 Plantilla** `isu/docs/plantilla-medidas.xlsx` (2026-11-27), con **63 hojas** en el formato de fábrica:
    - **11 hojas de guías que ya existen**, con sus valores cargados y los talles que faltan en blanco. Dicen "YA EXISTE" y qué productos las usan.
    - **52 hojas de productos sin guía**, con sus talles y medidas sugeridas según el tipo de prenda, sin valores:
      - shorts, bermudas y pantalones: ancho de cintura, ancho de cadera, ancho de muslo, tiro y largo total;
      - el resto de las prendas: ancho de hombro, ancho de pecho, largo de la prenda y largo de manga.
    - **Cómo se completa:**
      - Las notas van en la fila 1, después de una columna vacía. El importador las ignora.
      - Se pueden agregar o quitar filas de medidas.
      - Si dos productos comparten molde, se borra una hoja y se anota en la otra.
      - Una hoja sin valores no se importa, y el resto sí.
    - Se validó con el propio importador (`hojasAGuias`): las 11 hojas existentes se leen bien y las 52 vacías dan "No tiene ninguna medida cargada", como corresponde.
    - El script que la genera está en `fase0/plantilla.ts`, en la carpeta de la sesión.
  - [x] **0.3 Prueba de dibujo con sharp** (2026-11-27): funciona sin usar fuentes del sistema. Se probó con la configuración de fontconfig vacía, con tildes, Ñ y una tabla de 10 talles por 8 medidas.
    - Las líneas van en SVG y cada texto se dibuja con `sharp({ text: { fontfile, font, rgba } })`.
    - **Hay que usar TTF: woff2 no sirve.** Se suman `InstrumentSans-Regular.ttf` y `InstrumentSans-Bold.ttf`, que ya están en el mayorista, y se usa `Outfit-Bold.ttf`, que ya está en packages/ui.
    - Si el nombre de la familia está mal, sharp no avisa: usa otra fuente.
    - Tiempos: entre 0,1 y 0,5 s por imagen; la memoria extra va de 30 a 70 MB mientras dura el dibujo.
    - Queda por pulir en la 1.1:
      - el guion de las celdas vacías;
      - las columnas anchas ("XXL");
      - el recorte del color, que en el centro cae sobre la tapeta de la prenda.
    - Falta probarlo dentro del contenedor de Railway.
    - Los archivos de la prueba están en `spike-sharp/`, en la carpeta de la sesión.
- [x] Fase 1 (2026-11-27, sin commitear): la Fase 1 no la bloquea ninguna decisión pendiente; la 5 solo afecta a ML.
  - [x] **1.1 Dibujo y guardado de las imágenes** (2026-11-27, sin commitear).
    - Dibujo: `packages/almacen/src/dibujo.ts`, con las fuentes TTF en `packages/almacen/fuentes/`.
    - Regeneración: `apps/worker/src/fotos/auto.ts`, en la cola `fotos`.
    - Migración **0041** (`auto_hash`): las fotos con origen `auto/%` no cuentan para el tope de fotos del producto.
    - Cuándo se dispara: todo cambio del backoffice pasa por `invalidar()` y encola el producto, y el sync de Stocker encola los productos que cambiaron.
    - Pasada para todos: `POST /v1/admin/fotos-auto/regenerar` (rol operador).
    - Si los datos no cambiaron, no redibuja (lo controla con el hash).
    - Tests: api 406/406, worker 139/139 y almacen 7/7.
    - Muestras en `fase1-muestras/`, en la carpeta de la sesión.
    - Pendientes:
      - El recorte del color está en (40%, 58%) de la foto solo frente y es heurístico: hay que revisarlo con fotos reales en la hoja de contactos (2.4).
      - Falta probarlo en el contenedor de Railway.
      - Lint: los 3 errores son anteriores a este trabajo.
  - [x] **1.2 Fotos generales al final y nunca de portada** (2026-11-27).
    - `FotoPublica` tiene el campo `auto: "colores"|"guia"`.
    - En `packages/shared/src/fotos.ts` están `generalesAlFinal` y `fotoPortada`.
    - En la API, `GENERAL_AL_FINAL` ordena la grilla, el hover, el menú, el sitemap y la ficha.
    - En la web, la ficha, el pack y el OpenGraph usan la nueva regla. También la usan las miniaturas de reseñas, la cotización, los outfits y el mail de carritos.
    - El feed mayorista (`paraMayorista`) queda igual a propósito.
  - [x] **1.3 Feed de WhatsApp** (2026-11-27). El orden es: fotos del color, generales manuales, colores y guía.
    - El tope es de 10 fotos; las que se recortan son las del color o las manuales, nunca las dos automáticas.
    - El sitemap declara hasta 5 fotos, así que en productos con muchas fotos la guía puede quedar afuera. No afecta ni la ficha ni los feeds.
  - [x] **1.4 Revisión** (revisor-codigo y Opus). Se corrigió:
    - La subida de isu-fotos con "reemplazar" borraba también las imágenes `auto/*`.
    - La cola usaba `jobId` para no repetir trabajos, pero se perdía un cambio que llegara mientras se dibujaba. Ahora no usa `jobId` y corre de a uno, y el hash evita dibujar de más.
    - Si fallaba la lectura de una foto, la tarjeta de colores quedaba incompleta para siempre. Ahora se guarda un hash que obliga a redibujarla la próxima vez.
    - Queda aceptado: los archivos viejos se borran a los 60 s con un timer en memoria. Si el worker se reinicia en ese lapso, quedan huérfanos en el almacén, sin efecto visible.
  - **Resultado con todo junto, sobre una base limpia:**
    - typecheck en verde;
    - shared 123/123, almacen 7/7, api 406/406 y worker 139/139;
    - lint: solo los 3 errores que ya estaban (rutas.ts:578 y 598, conversiones.test.ts).
  - **Commit pendiente del dueño: "Isu v1.74".** Incluye la migración 0041 y la carpeta nueva `packages/almacen/fuentes/`; **hay que agregarla, o el build de producción se rompe**. No hay que incluir `datos-e2e/` ni `demo/`.
  - Después del deploy, correr la pasada `POST /v1/admin/fotos-auto/regenerar` y comprobar en Railway que el texto sale bien en el contenedor.
- [ ] Fase 2: medidas (se esperan el sábado)
- [ ] Fase 3: Mercado Libre (autorizada; empieza por la 3.0)
  - [x] **3.1** (2026-11-27, Stocker, sin commitear): `fotosPorColor` arma la lista con las fotos del color, después las generales manuales y al final las de la tienda (colores y guía), que reconoce por el campo `auto`.
    - `recortarFotos` aplica el tope `maxFotos` de la categoría sacando fotos reales, nunca las dos automáticas.
    - Si una variante no tiene ninguna foto real, se queda sin fotos (`SIN_FOTOS`) y no se publica: la guía nunca es la portada.
    - Se comprobó con un autocontrol con assert, porque Stocker no tiene un runner de tests.
    - Depende de isu v1.74, que es la que manda el campo `auto`. Antes de eso, las dos imágenes llegarían como generales manuales.
  - [x] **3.0 Qué acepta ML** (2026-11-27, investigador). Fuentes: developers.mercadolibre.com.ar/guias-de-talles y /validacion-de-guia-de-talles.
    - **No hay medidas libres.** Cada dominio (T_SHIRTS, PANTS, SHORTS, LEGGINGS, SWEATSHIRTS_AND_HOODIES, JACKETS_AND_COATS, VESTS…) tiene su lista cerrada, que se consulta con token en `GET /domains/MLA-<DOMINIO>/technical_specs?section=grids`. Sin token da 403; está probado.
    - Medidas de prenda documentadas, en pantalones: largo de la prenda, ancho de cintura, ancho de cadera, ancho de muslo, largo de la entrepierna y tiro delantero (`GARMENT_*_FROM`). Las de pecho, hombro y manga para remeras y buzos **no están documentadas**: hay que listarlas con el token.
    - Las guías se crean con `POST /catalog/charts`, con `measure_type CLOTHING_MEASURE`, que no se puede cambiar después. **No se editan**: solo se cambia el nombre y se agregan filas, y no se borran. Corregir un valor implica crear otra guía y reasignarla, y eso lo tiene que hacer la 3.2 sola.
    - Un rango se carga como `_FROM`/`_TO`, no como "44-46". Los valores van como "N cm".
    - No está documentado: el tope de filas, si las guías pasan por moderación, los talles de niños, ni si se puede reusar una guía en varios ítems.
    - Fotos: ML modera la **portada** con texto. En las fotos secundarias no encontramos una regla, y las nuestras nunca son portada.
    - **Plantilla ajustada (2026-11-27):** las hojas nuevas usan los nombres de ML.
      - Pantalones y shorts: ancho de cintura, ancho de cadera, ancho de muslo, tiro delantero, largo de la entrepierna y largo de la prenda.
      - Prendas de arriba: ancho de hombros, ancho de pecho, largo de la prenda y largo de manga.
  - [x] **3.2 y 3.3** (2026-11-27, Stocker, sin commitear; Opus revisó el mapeo).
    - Archivos: `src/services/mercadolibreGuiasService.js` (nuevo), cambios en `mercadolibrePublicarService.js` y la tabla nueva `mercadolibre_guias`, que crea `db.sync` con `(businessId, hash)` único.
    - Cada producto toma la guía de isu desde la API pública de la tienda y se arma la guía de ML del dominio del modelo.
      - El hash cubre todo el contenido: si es el mismo, se reusa la guía; si cambió, se crea otra.
      - Las guías se crean solo al publicar de verdad; la simulación y la validación no crean nada.
    - El SIZE de cada publicación es el talle de la guía de isu tal cual ("XXL").
    - Antes de publicar se compara la guía de ML con la de isu; si no coinciden, aparece `GUIA_ML_DISTINTA`.
    - Problemas nuevos:
      - de la guía: `SIN_GUIA_ISU`, `MEDIDA_SIN_EQUIVALENTE_ML`, `MEDIDA_SIN_RANGO_ML`, `MEDIDA_REPETIDA_ML`;
      - de ML: `TALLE_NO_ACEPTADO_ML`, `GUIA_SIN_GENERO`, `GUIA_ATRIBUTO_PEDIDO`, `SIN_DOMINIO_ML`, `ESPECIFICACIONES_ML`;
      - de la comparación: `GUIA_ML_ILEGIBLE`, `GUIA_ML_NO_CREADA`.
    - Ruta de solo lectura: `GET /api/mercadolibre/publicar/medidas?modelo=MLA…&dominio=T_SHIRTS[&crudo=1]`, con el mismo permiso que `/publicar/*`.
    - Autocontrol: `scripts/test-ml-guias.cjs`, 41/41 con un `http` simulado.
    - **No se probó contra ML real.** Faltan confirmar tres cosas:
      - el formato de `technical_specs`, que se mira con la ruta y `crudo=1`;
      - qué devuelve `POST /catalog/charts`;
      - cómo vienen los valores al leer la guía.
    - **Primer uso después del deploy:**
      1. Abrir la ruta de medidas con los modelos reales y mandar la respuesta a Opus.
      2. Ajustar los nombres de medidas de la plantilla si hace falta.
      3. Recién después, publicar un producto de prueba.
  - [x] El script viejo `test-ml-publicar.cjs` se actualizó a la regla nueva y pasa 119/119. La pantalla de publicar muestra el dominio del modelo y la guía de cada producto. El build del front anda con Node 22. **Commit pendiente del dueño en dos repos:** back "Stocker v4.07" y front.
  - [x] 2026-11-30, 3.4 (fotos): en isu se corrió la pasada de fotos automáticas y anduvo. En Stocker, en la pantalla "Publicar en Mercado Libre", la tarjeta "Fotos de la tienda en Mercado Libre" pone en **todas** las publicaciones de la cuenta las fotos que hoy tiene la tienda para su SKU, respetando el tope de la categoría. Primero hay que tocar "Ver qué cambiaría" y después "Actualizar N publicaciones".
    - En la tabla `mercadolibre_fotos` se guarda el hash de lo que se mandó. Las siguientes pasadas tocan solo las publicaciones que cambiaron en la tienda.
    - No se tocan dos casos:
      - las publicaciones del formato viejo, con variaciones;
      - las que no tienen fotos en la tienda.
    - Rutas: `POST /api/mercadolibre/publicar/fotos {simular}` y `GET …/fotos/estado`. El trabajo corre en segundo plano.
    - Test: `test-ml-publicar.cjs` pasa 125/125.
    - **Pendiente:**
      - el commit del dueño: back "Stocker v4.08" y front "Stocker v3.50";
      - la parte de la 3.4 de reasignar la guía nativa (`SIZE_GRID_ID`), que espera la ruta de medidas.
  - [x] 2026-11-30, nueva regla de topes del dueño: **hasta 5 fotos por color y hasta 5 generales**.
    - En isu:
      - "por color" cuenta todas las de ese color, de la prenda sola o con modelo;
      - antes había un cupo común de 5 × colores;
      - la tarjeta de colores y la guía no cuentan;
      - los cambios: migración 0042 (trigger), `puedeAgregarFoto`, admin, importador del mayorista y tests.
    - En ML, por publicación:
      - hasta 5 fotos del color, más 5 generales;
      - dentro de esas 5 generales van la tarjeta de colores y la guía, así que quedan 3 lugares para generales cargadas a mano;
      - en total son 10, que es el tope de ML.
    - En producción, antes del cambio, ningún producto pasaba la regla nueva.
  - [ ] Ojo para la 3.4: las publicaciones que ya existen tienen el SIZE "2XL" y las nuevas llevan "XXL". Hay que ver si ML deja cambiar el SIZE de una publicación activa; si no, la fila de la guía se crea con el talle que ya tiene la publicación.
  - [ ] **Para seguir con la 3.2 hacía falta:**
    1. ~~La decisión 5 del dueño~~: resuelta, se usan solo las medidas de ML.
    2. Listar las medidas reales con el token de ML. La forma prevista es una ruta de solo lectura en Stocker, que forma parte de la 3.2.
- [ ] Fase 2, 2026-11-30: llegó `docs/fase2/Guia_de_Talles_Consolidado_v3.xlsx`, con 54 modelos (51 de adultos y 3 de niños).
  - Ya está generado el Excel para importar en isu: `docs/fase2/guias-para-importar.xlsx`. Tiene 53 guías y todas pasan las reglas del backoffice.
  - Para asociarlas está `docs/fase2/asociar-en-consola.js`. Primero simula y después asocia cada guía a su producto. El cruce está en `asociar.json`.
  - Decisiones del dueño:
    - **Bota**: se adaptó a ML. En shorts, bermudas y la Biker pasa a "Ancho de muslo" (el cuaderno la llama "ancho pierna"). En los pantalones largos queda afuera, porque ML no tiene esa medida.
    - **Terry**: se usa la tabla "Bota Ajustable". La "Variante 2" no se usa.
    - Las guías con talles faltantes se cargan igual.
    - El cruce de nombres quedó aprobado. Japón y Cruze se agregaron a la tienda.
  - Medidas, con los nombres de ML:
    - Ancho de hombros
    - Ancho de pecho
    - Largo de la prenda
    - Largo de manga
    - Ancho de cintura
    - Ancho de cadera
    - Ancho de muslo
  - Pendiente de medir, porque la tienda vende talles que la guía no tiene:
    - Luxi: S, M
    - Legacy: 2XL
    - Rum: M, L, 3XL
    - Akil: 4XL
    - Roma: S
    - Classic: S
    - Wolf: 3XL
    - Fluor: 4XL, 5XL
    - Moron: L, XL
    - Loix: XL, 2XL
    - Cloe: 2XL
    - Oxford: M, XL
    - Biker: M, L
    - Kyro: XL
    - Guerra: S, M
    - Abyys: S a XL
    - Japón: S
    - Mary: S
    - Berlin: XS (y la guía trae 2XL, que no se vende)
    - Stussy: XL
    - Visa: 2XL
    - Picnic: L
    - Bretel: M
    - Cruze: M
    - Loan: 5XL
  - 2026-11-30: el dueño importó y asoció las guías. Se verificó en la API pública:
    - 50 de 53 quedaron asociadas tal cual;
    - Luxi y Quality también quedaron asociadas, pero se editaron a mano: Luxi tiene ahora S y M, y Quality se renombró a "Quality Pantalón";
    - Scout se asoció después y ya tiene "Scout Bermuda" con su imagen. Las 53 están completas;
    - el dueño dice que también corrió la pasada de fotos a ML. No se verificó desde acá: no hay acceso a ML;
    - en producción hay 64 productos con guía, los 64 con su imagen de guía, y los 81 tienen la tarjeta de colores.
  - Quedan sin productos las guías viejas que se reemplazan:
    - Recto Clasico Hombre
    - Calzas Mod 20
    - Mod 18
    - Mod 19
    - Bermuda Cargo
    - Relojero Chupin
    - Remera Rayada Hombre
    - Buzo Oversize
- [ ] 3.4 y guías de ML, 2026-11-30:
  - Regla del dueño: se publican los talles que ya tienen fila en la guía y los demás esperan. Cuando se midan, se modifica la guía de isu y la de ML se pone al día. Así funcionaba ya: `TALLE_FUERA_DE_GUIA` frena solo esa variante.
  - La respuesta real de `technical_specs` para PANTS, pedida por GET, trae solo la parte de la guía (marca, género, edad) y ninguna medida de fila.
    - Según la doc ("Consulta ficha técnica de la guía de talles"), la ficha va por **POST con GENDER y BRAND** en el cuerpo.
    - Stocker ahora la pide así, con el género y la marca de la publicación modelo.
    - También reconoce las medidas por el tag `CLOTHING_MEASURE` y el talle filtrable como `…FILTRABLE_SIZE(S)`.
  - **Ampliar en vez de duplicar:** si la guía de isu suma talles y los que ya estaban no cambian, se agregan filas a la guía de ML que ya existe (`POST /catalog/charts/{id}/rows`, confirmado en la doc). Las publicaciones que ya la usan no se tocan.
  - El talle de la fila se escribe "2XL", como las publicaciones y Stocker. ML exige que el SIZE del ítem sea idéntico al de su fila, y así ninguna publicación activa tiene que cambiar de talle.
  - **Pasada 3.4:** en Stocker, en la tarjeta "Guía de talles en Mercado Libre":
    - crea o amplía la guía de cada producto;
    - a cada publicación le pone `SIZE_GRID_ID` y `SIZE_GRID_ROW_ID`;
    - primero simula.
    - Rutas: `POST /api/mercadolibre/publicar/guias {simular}` y `GET …/guias/estado`.
  - Tests: `test-ml-guias.cjs` pasa 51 y `test-ml-publicar.cjs` pasa 127/127.
  - 2026-11-30, respuesta real de ML (con POST): trae las medidas de prenda (tag `CLOTHING_MEASURE`) y también las del cuerpo (`BODY_MEASURE`), que se descartan.
    - Nombres de ML: "Ancho de la cintura de la prenda", "Ancho del hombro de la prenda", etc. Se cruzan con los de isu sacando "prenda" y pasando "hombros" a singular.
    - Exigidas: ancho de cadera en PANTS y ancho de pecho en T_SHIRTS. El problema nuevo `MEDIDA_REQUERIDA_ML` avisa si faltan.
    - La primera simulación dio 808 errores porque no se veía ninguna medida. Ya está corregido; `test-ml-guias.cjs` pasa 56.
    - Con los nombres reales, 52 de 59 guías de la tienda quedan bien. Hay que corregir 7 en isu:
      - Buzo con Capucha (Monaco): usa los nombres sueltos "Hombro", "Pecho", "Manga" y "Cintura";
      - Abel: falta la cadera en 3XL;
      - Loan: tiene "Ancho Bota";
      - Niza: usa contornos;
      - Mary: tiene "Ancho de cintura", que ML no acepta en remeras;
      - Microfibra: guía vieja, en una publicación del formato viejo.
  - **Pendiente:**
    - después del deploy, volver a abrir la ruta de medidas: ahora tiene que mostrar las medidas;
    - correr "Ver qué cambiaría" de la tarjeta nueva y revisar los errores antes de aplicar.
- [ ] Fase 4
  - [x] 2026-11-28: el dueño commiteó y pusheó **Isu v1.74**, **Stocker v4.07** (back) y **Stocker v3.49** (front). Verificado en GitHub, con las fuentes y la migración 0041 incluidas.
  - [x] 2026-11-30: está en producción y Railway dibuja bien. El texto sale con las fuentes correctas y el recorte del color sobre la foto real queda muy bien (se probó en Visa, que es rayada).
    - Por ahora solo 11 productos tienen la tarjeta de colores y 8 la guía: son los que se tocaron después del deploy. **Falta correr la pasada para todos.**
  - [ ] Después del deploy:
    - en isu, correr `POST /v1/admin/fotos-auto/regenerar` y revisar una imagen en Railway;
    - en Stocker, abrir la ruta de medidas con `crudo=1`;
    - publicar un producto de prueba en ML.
