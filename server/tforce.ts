/**
 * Lectura y análisis de exportaciones T-Force (sin acceso a la base de datos).
 *
 * Formato real (verificado con Luis_de_Oya.zip):
 *  - Una carpeta por sesión: «<Ejercicio>_<DDMMAA>_<HHMMSS>_TEST». El sufijo _TEST NO indica el tipo de sesión.
 *  - Un archivo por SERIE: «<Deportista>_EJ_<Ejercicio>_<carga>kg_<DDMMAA>_<HHMMSS>.xls» (coma decimal en la carga).
 *  - .xls binario (BIFF8). Se usa SOLO la hoja SUBIDAS (fase concéntrica); BAJADAS no se lee nunca.
 *  - Datos traspuestos: columna A = etiquetas; fila 1 = nº de repetición; cada columna desde B = una repetición en orden real.
 *  - Etiquetas usadas: «CARGA (kg)», «Vel. Media Fase Propulsiva (m/s)» (VMP) y «Vel. Máxima (m/s)» (VMAX).
 * No se ejecuta nada del contenido importado: el ZIP se descomprime en memoria y solo se leen valores de celdas.
 */
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import * as XLSX from 'xlsx';
import type { VelocityVariable } from '../shared/exercises.ts';

export const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export class ZipRejectedError extends Error {}

export interface ParsedRep {
  /** Nº de repetición en el orden real de ejecución (fila 1 del Excel: 1, 2, 3…). */
  number: number;
  load: number;
  vmp: number | null;
  vmax: number | null;
  /** «Potencia Media Fase Propulsiva (W)», si existe en el archivo (variable secundaria). */
  power: number | null;
}

export interface ParsedSeries {
  path: string;
  fileName: string;
  folder: string;
  sha256: string;
  athleteRaw: string;
  exerciseRaw: string;
  /** Fecha y hora local de la serie según el nombre del archivo: «AAAA-MM-DDTHH:MM:SS». */
  datetime: string;
  loadFromName: number;
  loadFromSheet: number | null;
  /** true si la carga del nombre no coincide con «CARGA (kg)» del Excel (la serie no se importa). */
  loadMismatch: boolean;
  reps: ParsedRep[];
}

export interface FileIssue {
  path: string;
  level: 'error' | 'warning';
  message: string;
}

export interface ZipReadResult {
  series: ParsedSeries[];
  issues: FileIssue[];
  ignored: string[];
}

/** Normaliza para comparar etiquetas y nombres: sin tildes, sin mayúsculas, sin espacios ni guiones bajos. */
export function normKey(s: unknown): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s_]+/g, '');
}

/** Nombre legible para comparar personas: «Luis_De_Oya» → «luis de oya». */
export function normName(s: unknown): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .trim();
}

const LABELS = {
  load: normKey('CARGA (kg)'),
  vmp: normKey('Vel. Media Fase Propulsiva (m/s)'),
  vmax: normKey('Vel. Máxima (m/s)'),
  power: normKey('Potencia Media Fase Propulsiva (W)'),
};

const FILE_RE = /^(.+?)_EJ_(.+)_(\d+(?:[.,]\d+)?)kg_(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.xlsx?$/i;

function isDangerousPath(p: string) {
  return (
    p.includes('\0') ||
    p.startsWith('/') ||
    p.startsWith('\\') ||
    /^[a-zA-Z]:/.test(p) ||
    p.split(/[\\/]/).some((seg) => seg === '..')
  );
}

function positive(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** Lee una hoja SUBIDAS traspuesta. Lanza Error con un mensaje claro si el archivo no se puede interpretar. */
function readSubidas(bytes: Uint8Array): { reps: ParsedRep[]; loadFromSheet: number | null } {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(bytes, { type: 'array', sheets: 'SUBIDAS', cellFormula: false, cellHTML: false, cellText: false });
  } catch {
    throw new Error('archivo Excel corrupto o incompleto');
  }
  const sh = wb.Sheets['SUBIDAS'];
  if (!sh) throw new Error('no tiene la hoja SUBIDAS');
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sh, { header: 1, raw: true, defval: null });
  if (rows.length < 2) throw new Error('la hoja SUBIDAS está vacía');
  const header = (rows[0] ?? []).slice(1);
  let n = 0;
  while (n < header.length && header[n] !== null && header[n] !== '') n++;
  if (n === 0) throw new Error('la hoja SUBIDAS no tiene repeticiones');
  for (let i = 0; i < n; i++) {
    if (Number(header[i]) !== i + 1) throw new Error(`numeración de repeticiones no válida en la fila 1 (columna ${i + 2})`);
  }
  const find = (key: string) => rows.find((r) => normKey(r?.[0]) === key);
  const loadRow = find(LABELS.load);
  const vmpRow = find(LABELS.vmp);
  const vmaxRow = find(LABELS.vmax);
  const powerRow = find(LABELS.power);
  if (!loadRow) throw new Error('falta la fila «CARGA (kg)» en SUBIDAS');
  if (!vmpRow && !vmaxRow) throw new Error('faltan las filas de velocidad en SUBIDAS');
  const reps: ParsedRep[] = [];
  for (let i = 1; i <= n; i++) {
    const load = positive(loadRow[i]);
    if (load == null) throw new Error(`carga no válida en la repetición ${i}`);
    reps.push({
      number: i,
      load,
      vmp: vmpRow ? positive(vmpRow[i]) : null,
      vmax: vmaxRow ? positive(vmaxRow[i]) : null,
      power: powerRow ? positive(powerRow[i]) : null,
    });
  }
  const loads = [...new Set(reps.map((r) => r.load))];
  return { reps, loadFromSheet: loads.length === 1 ? loads[0] : null };
}

/** Descomprime y lee un ZIP de T-Force. Lanza ZipRejectedError si el ZIP es inválido, peligroso o demasiado grande. */
export function readTForceZip(buf: Uint8Array): ZipReadResult {
  if (buf.byteLength === 0) throw new ZipRejectedError('El archivo está vacío.');
  if (buf.byteLength > MAX_ZIP_BYTES) throw new ZipRejectedError(`El ZIP supera el tamaño máximo (${MAX_ZIP_BYTES / 1024 / 1024} MB).`);
  if (!(buf[0] === 0x50 && buf[1] === 0x4b)) throw new ZipRejectedError('El archivo no es un ZIP válido.');

  const names: string[] = [];
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buf, {
      filter: (f) => {
        names.push(f.name);
        if (names.length > MAX_ENTRIES) throw new ZipRejectedError('El ZIP contiene demasiados archivos.');
        if (isDangerousPath(f.name)) throw new ZipRejectedError(`El ZIP contiene una ruta peligrosa y se ha rechazado: «${f.name}».`);
        const lower = f.name.toLowerCase();
        const wanted = /\.xlsx?$/.test(lower) && !lower.startsWith('__macosx/') && !lower.split('/').pop()!.startsWith('.');
        if (!wanted) return false;
        if (f.originalSize > MAX_FILE_BYTES) throw new ZipRejectedError(`«${f.name}» es demasiado grande.`);
        total += f.originalSize;
        if (total > MAX_TOTAL_BYTES) throw new ZipRejectedError('El contenido descomprimido del ZIP es demasiado grande.');
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ZipRejectedError) throw e;
    throw new ZipRejectedError('El ZIP está dañado o mal formado y no se puede leer.');
  }

  const ignored = names.filter((n) => !n.endsWith('/') && !(n in files));
  const series: ParsedSeries[] = [];
  const issues: FileIssue[] = [];
  for (const [p, bytes] of Object.entries(files)) {
    const parts = p.split('/');
    const fileName = parts[parts.length - 1];
    const folder = parts.slice(0, -1).join('/');
    const m = fileName.match(FILE_RE);
    if (!m) {
      issues.push({ path: p, level: 'error', message: 'el nombre no sigue el formato de T-Force (<Deportista>_EJ_<Ejercicio>_<carga>kg_<DDMMAA>_<HHMMSS>.xls)' });
      continue;
    }
    const [, athleteRaw, exerciseRaw, loadTxt, dd, mm, yy, hh, mi, ss] = m;
    const d = Number(dd), mo = Number(mm), h = Number(hh), min = Number(mi), s = Number(ss);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || min > 59 || s > 59) {
      issues.push({ path: p, level: 'error', message: 'fecha u hora no válida en el nombre del archivo' });
      continue;
    }
    const loadFromName = Number(loadTxt.replace(',', '.'));
    try {
      const { reps, loadFromSheet } = readSubidas(bytes);
      const loadMismatch = loadFromSheet == null || Math.abs(loadFromSheet - loadFromName) > 0.005;
      if (loadMismatch)
        issues.push({
          path: p,
          level: 'warning',
          message:
            loadFromSheet == null
              ? 'las repeticiones tienen cargas distintas en «CARGA (kg)»; la serie no se importará'
              : `la carga del nombre (${loadFromName} kg) no coincide con «CARGA (kg)» del Excel (${loadFromSheet} kg); la serie no se importará`,
        });
      series.push({
        path: p,
        fileName,
        folder,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        athleteRaw,
        exerciseRaw,
        datetime: `20${yy}-${mm}-${dd}T${hh}:${mi}:${ss}`,
        loadFromName,
        loadFromSheet,
        loadMismatch,
        reps,
      });
    } catch (e) {
      issues.push({ path: p, level: 'error', message: `no se puede interpretar: ${(e as Error).message}` });
    }
  }
  series.sort((a, b) => a.datetime.localeCompare(b.datetime) || a.path.localeCompare(b.path));
  return { series, issues, ignored };
}

/* ============================== Análisis de una sesión ============================== */

export interface SeriesSummary {
  datetime: string;
  fileName: string;
  sha256: string;
  load: number;
  repCount: number;
  best: number;
  first: number;
  last: number;
}

export interface SessionGroup {
  key: string;
  folder: string;
  date: string;
  athleteRaw: string;
  exerciseRaw: string;
  series: ParsedSeries[];
}

/** Agrupa las series en sesiones: por carpeta y, dentro de ella, por deportista, ejercicio y fecha. */
export function groupSessions(series: ParsedSeries[]): SessionGroup[] {
  const map = new Map<string, SessionGroup>();
  for (const s of series) {
    const date = s.datetime.slice(0, 10);
    const key = [s.folder, normKey(s.athleteRaw), normKey(s.exerciseRaw), date].join('|');
    if (!map.has(key)) map.set(key, { key, folder: s.folder, date, athleteRaw: s.athleteRaw, exerciseRaw: s.exerciseRaw, series: [] });
    map.get(key)!.series.push(s);
  }
  return [...map.values()].sort((a, b) => a.series[0].datetime.localeCompare(b.series[0].datetime));
}

/**
 * Resume una serie con la variable de velocidad del ejercicio (VMP o VMAX, nunca ambas).
 * null si alguna repetición no tiene un valor válido de esa variable.
 */
export function summarize(s: ParsedSeries, vt: VelocityVariable): SeriesSummary | null {
  const v = s.reps.map((r) => (vt === 'VMP' ? r.vmp : r.vmax));
  if (v.some((x) => x == null)) return null;
  const vs = v as number[];
  return {
    datetime: s.datetime,
    fileName: s.fileName,
    sha256: s.sha256,
    load: s.loadFromName,
    repCount: vs.length,
    best: Math.max(...vs),
    first: vs[0],
    last: vs[vs.length - 1],
  };
}

export interface TestAnalysis {
  /** Una velocidad por carga: la mejor repetición de esa carga (series hasta la carga máxima). */
  curve: { load: number; velocity: number; datetime: string }[];
  /** Series posteriores a la carga máxima (no forman parte de la curva). */
  excluded: string[];
  peakLoad: number;
}

export interface TrainingAnalysis {
  /** Cargas que aparecen en 3 o más series independientes (archivos distintos). */
  candidates: { load: number; series: string[] }[];
  ambiguous: boolean;
  message: string | null;
  /** Propuesta de las tres series principales (fecha y hora de cada una), o null si no hay una propuesta segura. */
  proposal: { load: number; series: string[] } | null;
}

export interface SessionAnalysis {
  classification: 'test' | 'training' | 'unknown';
  reasons: string[];
  test: TestAnalysis;
  training: TrainingAnalysis;
  /** Estado del deportista: una entrada por carga con la velocidad más alta de todas sus series y repeticiones. */
  status: { load: number; velocity: number; datetime: string }[];
}

const sameLoad = (a: number, b: number) => Math.abs(a - b) < 1e-6;

export function analyzeTest(series: SeriesSummary[]): TestAnalysis {
  const peakLoad = Math.max(...series.map((s) => s.load));
  const peakIdx = series.findIndex((s) => sameLoad(s.load, peakLoad));
  const included = series.slice(0, peakIdx + 1);
  const curve: TestAnalysis['curve'] = [];
  for (const s of included) {
    const c = curve.find((x) => sameLoad(x.load, s.load));
    if (!c) curve.push({ load: s.load, velocity: s.best, datetime: s.datetime });
    else if (s.best > c.velocity) Object.assign(c, { velocity: s.best, datetime: s.datetime });
  }
  curve.sort((a, b) => a.load - b.load);
  return { curve, excluded: series.slice(peakIdx + 1).map((s) => s.datetime), peakLoad };
}

export function analyzeTraining(series: SeriesSummary[]): TrainingAnalysis {
  const byLoad = new Map<number, SeriesSummary[]>();
  for (const s of series) {
    const k = [...byLoad.keys()].find((l) => sameLoad(l, s.load)) ?? s.load;
    byLoad.set(k, [...(byLoad.get(k) ?? []), s]);
  }
  const candidates = [...byLoad.entries()]
    .filter(([, ss]) => ss.length >= 3)
    .map(([load, ss]) => ({ load, series: ss.map((s) => s.datetime) }));
  if (candidates.length === 0)
    return { candidates, ambiguous: false, message: 'Ninguna carga aparece en tres series independientes: no hay serie principal.', proposal: null };
  if (candidates.length > 1)
    return {
      candidates,
      ambiguous: true,
      message: `Varias cargas aparecen en tres o más series (${candidates.map((c) => `${c.load} kg`).join(', ')}). Elige la serie principal.`,
      proposal: null,
    };
  const c = candidates[0];
  if (c.series.length === 3) return { candidates, ambiguous: false, message: null, proposal: c };
  // Más de tres series a la misma carga: se proponen las tres con más repeticiones (las de calentamiento suelen tener menos).
  const ss = byLoad.get(c.load)!;
  const top = [...ss].sort((a, b) => b.repCount - a.repCount || a.datetime.localeCompare(b.datetime)).slice(0, 3);
  const proposal = { load: c.load, series: top.map((s) => s.datetime).sort() };
  const reps = ss.map((s) => `${s.datetime.slice(11)} (${s.repCount} rep.)`).join(', ');
  return {
    candidates,
    ambiguous: true,
    message: `La carga de ${c.load} kg aparece en ${ss.length} series: ${reps}. Se proponen las tres de más repeticiones; confírmalo.`,
    proposal,
  };
}

/** Clasifica una sesión combinando secuencia de cargas, nº de series y repeticiones por serie. */
export function analyzeSession(series: SeriesSummary[]): SessionAnalysis {
  const test = analyzeTest(series);
  const training = analyzeTraining(series);
  const peakIdx = series.findIndex((s) => sameLoad(s.load, test.peakLoad));
  const prefix = series.slice(0, peakIdx + 1);
  const increasing = prefix.every((s, i) => i === 0 || s.load > prefix[i - 1].load);
  const fewReps = prefix.every((s) => s.repCount <= 3);
  const reasons: string[] = [];
  let classification: SessionAnalysis['classification'];
  if (training.candidates.length === 0 && prefix.length >= 4 && increasing && fewReps) {
    classification = 'test';
    reasons.push(`Cargas crecientes hasta ${test.peakLoad} kg (${prefix.length} cargas) con pocas repeticiones por serie (≤ 3).`);
    if (test.excluded.length) reasons.push(`${test.excluded.length} serie(s) posteriores a la carga máxima quedan fuera de la curva.`);
  } else if (training.candidates.length > 0) {
    classification = 'training';
    reasons.push(`Hay series repetidas a la misma carga (${training.candidates.map((c) => `${c.load} kg × ${c.series.length}`).join(', ')}).`);
  } else {
    classification = 'unknown';
    reasons.push('El patrón de cargas y repeticiones no permite distinguir con seguridad si es un test o un entrenamiento.');
  }
  const status: SessionAnalysis['status'] = [];
  for (const s of series) {
    const e = status.find((x) => sameLoad(x.load, s.load));
    if (!e) status.push({ load: s.load, velocity: s.best, datetime: s.datetime });
    else if (s.best > e.velocity) Object.assign(e, { velocity: s.best, datetime: s.datetime });
  }
  status.sort((a, b) => a.load - b.load);
  return { classification, reasons, test, training, status };
}
