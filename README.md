# Plataforma de monitorización de la velocidad de ejecución (VBT)

Sentadilla profunda y press de banca → **VMP** · Remo tumbado → **VMAX**.

## Requisitos

- Node.js 20 o superior (probado con Node 26).

## Instalación

```bash
npm install
```

> En Windows sin Python, si `npm install` falla al compilar `better-sqlite3`, usa `npm install --ignore-scripts`:
> el paquete ya incluye el binario para Windows (win32-x64).
>
> Con npm ≥ 11 puede aparecer un aviso de *install scripts* para `better-sqlite3` y `esbuild`.
> Si `npm run dev` falla al cargar alguno de ellos, ejecuta `npm install-scripts approve better-sqlite3 esbuild` y `npm rebuild`.

## Arranque

Desarrollo (interfaz con recarga automática):

```bash
npm run dev
```

- Interfaz: http://localhost:5173
- API REST: http://localhost:3001/api

Producción (el servidor sirve también la interfaz compilada en http://localhost:3001):

```bash
npm run build
npm start
```

La base de datos SQLite se guarda en `server/data/vbt.db` (la primera vez se crea la temporada del año actual con los ciclos 1 y 2).
Se puede cambiar con la variable de entorno `VBT_DB_PATH` (y el puerto de la API con `API_PORT`).

### Migraciones y copias de seguridad

El esquema tiene versión (`PRAGMA user_version`; migraciones en `server/db.ts`). Al arrancar con una base de datos antigua,
antes de migrar se guarda una copia completa en `server/data/backups/`. Las migraciones no borran datos.

## Navegación

Temporadas → Ciclos (numerados desde 1 en cada temporada) → Sentadilla profunda · Press de banca · Remo tumbado · CMJ → deportistas →
Pre-test · Seguimiento del entrenamiento · Estado del deportista · Post-test (en el CMJ: Registro habitual · Historial y variabilidad ·
CMJ-fatiga).

- **IMPORTAR SESIÓN T-FORCE** (ficha del deportista): ZIP de exportaciones T-Force → vista previa → confirmar. Desde la v2.1 se guardan
  todas las repeticiones de cada serie (VMP, VMAX y potencia media propulsiva en bruto).
- **Seguimiento**: el botón ▸ de cada sesión despliega sus series principales (una debajo de otra; la 1.ª resume la fila) y, aparte, las
  demás series, con la tabla de repeticiones, la pérdida de velocidad respecto a la repetición más rápida de la serie y su gráfico.
- **Renombrar** temporadas y ciclos (botón junto al título): solo cambia el nombre.
- **Curva carga-velocidad** (sentadilla y banca): modelo único polinómico de 2.º grado V = a + b·Carga + c·Carga²
  (`shared/curve.ts`, mínimo 3 cargas distintas). Lo usan la gráfica, el 1RM estimado, el seguimiento, el estado y la exportación.
- **Análisis científico** (enlace en la cabecera, `/analisis`): solo sesiones de entrenamiento (sin Pre-test ni Post-test). Niveles VBT:
  Sesión (aproximaciones + series efectivas) · Todas las series (las 3 series efectivas) · Serie 1 · Serie 2 · Serie 3; niveles CMJ:
  Registro habitual · Registro fatiga. Velocidad media e intensidad media (%RM con el 1RM del Pre-test del ciclo), Nº de sesión,
  filtros, dispersión X-Y con recta de regresión o evolución con media grupal, banda ±1 DE, sujetos individuales y color por deportista.
  La potencia se sigue guardando, pero no se ofrece como variable.
- **CMJ** (`shared/cmj.ts`): registro manual de 3 o 5 saltos → altura media válida, máxima, SD (muestral), CV; historial de la persona en
  la temporada (media y CV históricos) con cambio significativo en amarillo o verde; CMJ-fatiga (5/10/15 s por defecto, configurables) con
  recuperación (%) respecto al último CMJ habitual del mismo día.
- **EXPORTAR CICLO** (pantalla del ciclo): ZIP con `manifest.json` y CSV recuperables.
- **Eliminar ciclo** (pantalla del ciclo): borrado en cascada con confirmación del ciclo, la temporada y los registros afectados.
- El Post-test de un ciclo pasa automáticamente al Pre-test vacío del ciclo siguiente de la misma temporada (misma persona y ejercicio).

## Tests

```bash
npm test
npm run typecheck
```

- `tests/calc.test.ts`: curva polinómica (ajuste, R², 1RM, seguimiento, estado y casos límite), comparación pre/post,
  pérdida de velocidad e índice de esfuerzo.
- `tests/intensityTable.test.ts`: tabla %1RM – velocidad (caso de referencia de Excel, ±1E-6 m/s), validaciones,
  sentadilla/banca con su 1RM estimado y remo tumbado con VMAX (incluida la importación T-Force).
- `tests/api.test.ts`: API, separación de datos entre deportistas, ejercicios y ciclos, borrado en cascada y persistencia.
- `tests/v21.test.ts`: renombrar, eliminación sin huérfanos, distribución F, comparación de modelos, pérdida de velocidad por serie,
  repeticiones importadas, detalle de sesión (VMP/VMAX), estadística, módulo científico (niveles Sesión / Todas las series / Serie 1-3,
  velocidad e intensidad media, media grupal y banda), exportación y migración v5 → v6.
- `tests/cmj.test.ts`: cálculos CMJ con los ejemplos de la especificación, historial y cambio significativo, CMJ-fatiga, API, análisis
  científico, exportación con ida y vuelta y migración v6 → v7.
- `tests/platform.test.ts`: migración, temporadas, eliminación de ciclos, identidad, transferencia, importador T-Force
  (con `tests/fixtures/Luis_de_Oya.zip`), estado del deportista y exportación con prueba de ida y vuelta.

## Estructura

```
shared/curve.ts      Curva carga-velocidad polinómica de 2.º grado de sentadilla/banca (1RM, seguimiento, estado)
shared/calc.ts       Pares válidos, comparación pre/post, pérdida de velocidad, índice de esfuerzo y estado del deportista
shared/intensityTable.ts  Tabla %1RM – velocidad (30–90 %): regresión de 2.º grado V ~ %1RM con el 1RM de la plataforma;
                     en el remo tumbado es también la referencia del seguimiento y del estado
shared/exercises.ts  Configuración por ejercicio (tipo VBT o salto, variable VMP/VMAX, modelo, V1RM por defecto y fuente)
shared/cmj.ts        CMJ: altura media válida, máxima, SD, CV, historial, cambio significativo y recuperación de la fatiga
shared/stats.ts      Estadística descriptiva, regresión lineal simple, media grupal y banda ±1 DE
shared/analysis.ts   Observaciones, variables y filtros del módulo Análisis científico (v2.1)
server/db.ts         Esquema, migraciones versionadas y copias de seguridad
server/app.ts        API Express
server/tforce.ts     Lectura y análisis de exportaciones T-Force (solo la hoja SUBIDAS)
server/importer.ts   Vista previa y confirmación de la importación
server/transfer.ts   Transferencia Post-test → Pre-test y procedencia
server/export.ts     Exportación del ciclo (ZIP) y reconstrucción
client/              Interfaz React + Vite + Chart.js
tests/               Vitest
```

## Rutas

`/analisis` (Análisis científico) · `/` → `/temporada/:seasonId` → `/ciclo/:cycleId` → `/ciclo/:cycleId/:ejercicio/:athleteId/(pre-test|seguimiento|estado|post-test)`
· CMJ: `/ciclo/:cycleId/cmj/:athleteId/(registro-habitual|historial|cmj-fatiga)`

Ejercicios: `sentadilla-profunda`, `press-de-banca`, `remo-tumbado`, `cmj`.
