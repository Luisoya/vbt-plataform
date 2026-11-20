# Plataforma de monitorización de la velocidad de ejecución (VBT)

Sentadilla profunda y press de banca → **VMP** · Remo tumbado → **VMAX**.

## Requisitos

- Node.js 20 o superior (probado con Node 26).

## Instalación

```bash
npm install
```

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

Temporadas → Ciclos (numerados desde 1 en cada temporada) → Sentadilla profunda · Press de banca · Remo tumbado → deportistas →
Pre-test · Seguimiento del entrenamiento · Estado del deportista · Post-test.

- **IMPORTAR SESIÓN T-FORCE** (ficha del deportista): ZIP de exportaciones T-Force → vista previa → confirmar.
- **EXPORTAR CICLO** (pantalla del ciclo): ZIP con `manifest.json` y CSV recuperables.
- **Eliminar ciclo** (pantalla del ciclo): borrado en cascada con confirmación del ciclo, la temporada y los registros afectados.
- El Post-test de un ciclo pasa automáticamente al Pre-test vacío del ciclo siguiente de la misma temporada (misma persona y ejercicio).

## Tests

```bash
npm test
npm run typecheck
```

- `tests/calc.test.ts`: regresión, R², 1RM, tabla 40–80 %, ecuación fija del remo (valores de control e inversa),
  pérdida de velocidad e índice de esfuerzo, y **no regresión** de sentadilla y press de banca frente a
  `tests/fixtures/linear-baseline.json` (resultados capturados antes de la actualización).
- `tests/api.test.ts`: API, separación de datos entre deportistas, ejercicios y ciclos, borrado en cascada y persistencia.
- `tests/platform.test.ts`: migración, temporadas, eliminación de ciclos, identidad, transferencia, importador T-Force
  (con `tests/fixtures/Luis_de_Oya.zip`), estado del deportista y exportación con prueba de ida y vuelta.

## Estructura

```
shared/calc.ts       Todos los cálculos, documentados en un único lugar (recta de sentadilla/banca, ecuación fija del remo,
                     tabla 40–80 %, seguimiento, índice de esfuerzo, estado del deportista)
shared/exercises.ts  Configuración por ejercicio (variable VMP/VMAX, modelo, V1RM por defecto y fuente)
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

`/` → `/temporada/:seasonId` → `/ciclo/:cycleId` → `/ciclo/:cycleId/:ejercicio/:athleteId/(pre-test|seguimiento|estado|post-test)`

Ejercicios: `sentadilla-profunda`, `press-de-banca`, `remo-tumbado`.
