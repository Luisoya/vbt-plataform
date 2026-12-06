import 'chart.js/auto';
import type { Plugin } from 'chart.js';
import { Chart } from 'react-chartjs-2';
import type { ChartCurve } from '../model.ts';
import { fmt, fmtSigned } from '../format.ts';

const INK = '#14171f';
const ACCENT = '#1f5eff';
const POS = 'rgba(18,148,90,.8)';
const NEG = 'rgba(210,60,60,.8)';
const FONT = { family: 'Inter, system-ui, sans-serif' };

/* ---------- Curva carga-velocidad ---------- */
const PRE_GREY = '#9aa3ad';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function curveDatasets(c: ChartCurve, prefix: string, style: 'main' | 'reference'): any[] {
  const main = style === 'main';
  const pointColor = main ? ACCENT : PRE_GREY;
  const lineColor = main ? INK : PRE_GREY;
  const name = (s: string) => (prefix ? `${prefix}: ${s}` : cap(s));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ds: any[] = [
    {
      type: 'scatter',
      label: name('datos registrados'),
      data: c.points.map((pt) => ({ x: pt.load, y: pt.velocity })),
      backgroundColor: main ? pointColor : '#ffffff',
      borderColor: pointColor,
      borderWidth: main ? 0 : 2,
      pointRadius: 5,
      order: main ? 1 : 4,
    },
  ];
  if (c.line) {
    ds.push({
      type: 'line',
      label: name(c.lineLabel),
      data: c.line,
      borderColor: lineColor,
      borderWidth: main ? 1.5 : 2,
      borderDash: main ? [5, 4] : [2, 3],
      pointRadius: 0,
      pointHitRadius: 0,
      tension: 0,
      order: main ? 2 : 5,
    });
  }
  if (c.marker) {
    ds.push({
      type: 'scatter',
      label: name(c.marker.label),
      data: [{ x: c.marker.x, y: c.marker.y }],
      backgroundColor: main ? INK : '#ffffff',
      borderColor: lineColor,
      borderWidth: main ? 0 : 2,
      pointStyle: 'rectRot',
      pointRadius: 8,
      order: main ? 0 : 3,
    });
  }
  return ds;
}

/**
 * Gráfico carga-velocidad. Con `reference` (pre-test) superpone esa curva en gris para compararla
 * con la del test actual (post-test). Cada curva se calcula solo con los datos de su propio test.
 */
export function LoadVelocityChart({
  curve,
  vt,
  label,
  reference,
}: {
  curve: ChartCurve;
  vt: string;
  label?: string;
  reference?: ChartCurve & { label: string };
}) {
  const datasets = [
    ...curveDatasets(curve, reference ? (label ?? '') : '', 'main'),
    ...(reference ? curveDatasets(reference, reference.label, 'reference') : []),
  ];
  return (
    <Chart
      type="scatter"
      data={{ datasets }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { type: 'linear', min: 0, title: { display: true, text: 'Carga (kg)', font: FONT } },
          y: { beginAtZero: true, title: { display: true, text: `${vt} (m/s)`, font: FONT } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10, font: FONT, sort: (a, b) => (a.datasetIndex ?? 0) - (b.datasetIndex ?? 0) } },
          tooltip: {
            callbacks: {
              label: (c) => `${c.dataset.label}: ${fmt(c.parsed.x, 1)} kg · ${fmt(c.parsed.y, 2)} m/s (${vt})`,
            },
          },
        },
      }}
    />
  );
}

/* ---------- Evolución de la diferencia ---------- */
export interface TrackingPoint {
  label: string;
  load: number | null;
  vel: number | null;
  ref: number | null;
  diff: number | null;
  /** Diferencia relativa (%) = diff / ref · 100. */
  pct: number | null;
}

const zeroLine: Plugin<'bar'> = {
  id: 'zeroLine',
  afterDatasetsDraw(chart) {
    const y = chart.scales.y;
    if (!y) return;
    const py = y.getPixelForValue(0);
    if (py < y.top || py > y.bottom) return;
    const { ctx, chartArea } = chart;
    ctx.save();
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(chartArea.left, py);
    ctx.lineTo(chartArea.right, py);
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.font = '600 11px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('0 = referencia pre-test', chartArea.right - 4, py - 5);
    ctx.restore();
  },
};

/** Con `relative` se representan las diferencias en % respecto a la referencia del pre-test. */
export function TrackingChart({ points, vt, relative = false }: { points: TrackingPoint[]; vt: string; relative?: boolean }) {
  const diffs = points.map((p) => (relative ? p.pct : p.diff));
  const unit = relative ? '%' : 'm/s';
  return (
    <Chart
      type="bar"
      plugins={[zeroLine]}
      data={{
        labels: points.map((p) => p.label),
        datasets: [
          {
            type: 'line' as const,
            label: 'Tendencia',
            data: diffs,
            borderColor: INK,
            borderWidth: 1.5,
            pointRadius: 3,
            pointBackgroundColor: INK,
            spanGaps: true,
            order: 0,
          },
          {
            type: 'bar' as const,
            label: `Diferencia de ${vt} (${unit})`,
            data: diffs,
            backgroundColor: diffs.map((d) => (d != null && d >= 0 ? POS : NEG)),
            borderRadius: 4,
            order: 1,
          },
        ],
      }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { title: { display: true, text: 'Sesión (orden de registro)', font: FONT } },
          y: { beginAtZero: true, title: { display: true, text: `Diferencia de ${vt} (${unit})`, font: FONT } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            filter: (item) => item.datasetIndex === 1,
            callbacks: {
              label: (c) => {
                const p = points[c.dataIndex];
                return [
                  `Carga: ${fmt(p.load, 1)} kg`,
                  `${vt} 1.ª repetición: ${fmt(p.vel, 2)} m/s`,
                  `${vt} referencia pre-test: ${fmt(p.ref, 3)} m/s`,
                  `Diferencia: ${fmtSigned(p.diff, 3)} m/s (${fmtSigned(p.pct, 1)} %)`,
                ];
              },
            },
          },
        },
      }}
    />
  );
}

/* ---------- Seguimiento: evolución temporal de V1 y V2 ---------- */
export interface V1V2Point {
  label: string;
  load: number | null;
  v1: number | null;
  v2: number | null;
}

export function V1V2Chart({ points, vt }: { points: V1V2Point[]; vt: string }) {
  const labels = points.map((p) => (p.load != null ? [p.label, `${fmt(p.load, 1)} kg`] : [p.label]));
  return (
    <Chart
      type="line"
      data={{
        labels,
        datasets: [
          { label: `V1 · ${vt} rep. más rápida`, data: points.map((p) => p.v1), borderColor: ACCENT, backgroundColor: ACCENT, pointRadius: 4, spanGaps: true, tension: 0 },
          { label: `V2 · ${vt} última rep.`, data: points.map((p) => p.v2), borderColor: INK, backgroundColor: INK, borderDash: [5, 4], pointRadius: 4, spanGaps: true, tension: 0 },
        ],
      }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { title: { display: true, text: 'Sesión (fecha · carga principal)', font: FONT } },
          y: { title: { display: true, text: `${vt} (m/s)`, font: FONT } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10, font: FONT } },
          tooltip: {
            callbacks: {
              title: (items) => {
                const p = points[items[0].dataIndex];
                return `${p.label}${p.load != null ? ` · ${fmt(p.load, 1)} kg` : ''}`;
              },
              label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 3)} m/s`,
            },
          },
        },
      }}
    />
  );
}

/* ---------- v2.1: evolución de la velocidad dentro de una serie ---------- */
/**
 * Una serie: eje X = nº de repetición (orden real), eje Y = velocidad del ejercicio (VMP o VMAX).
 * Se dibujan TODOS los valores originales (sin suavizar); la repetición más rápida (referencia, 0 %) se resalta.
 */
export function RepChart({
  reps,
  losses,
  bestIndex,
  vt,
}: {
  reps: { rep_number: number; velocity_ms: number | null }[];
  losses: (number | null)[];
  bestIndex: number | null;
  vt: string;
}) {
  return (
    <Chart
      type="line"
      data={{
        labels: reps.map((r) => String(r.rep_number)),
        datasets: [
          {
            label: `${vt} (m/s)`,
            data: reps.map((r) => r.velocity_ms),
            borderColor: INK,
            borderWidth: 1.5,
            tension: 0,
            spanGaps: false,
            pointRadius: reps.map((_, i) => (i === bestIndex ? 7 : 4)),
            pointBackgroundColor: reps.map((_, i) => (i === bestIndex ? ACCENT : INK)),
            pointBorderColor: reps.map((_, i) => (i === bestIndex ? ACCENT : INK)),
          },
        ],
      }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { title: { display: true, text: 'Repetición', font: FONT } },
          y: { title: { display: true, text: `${vt} (m/s)`, font: FONT } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (c) => {
                const l = losses[c.dataIndex];
                const tag = c.dataIndex === bestIndex ? ' · repetición más rápida (referencia)' : '';
                return `${fmt(c.parsed.y, 3)} m/s (${vt}) · pérdida ${l != null ? `${fmt(l, 1)} %` : '—'}${tag}`;
              },
            },
          },
        },
      }}
    />
  );
}

/* ---------- v2.1: análisis científico · dispersión con recta de regresión ---------- */
const PALETTE = ['#1f5eff', '#d23c3c', '#12945a', '#b26b00', '#7a3ff2', '#0f8ea8', '#c2357a', '#5b6472'];

export interface ScatterGroup {
  label: string;
  points: { x: number; y: number; origin: string }[];
}

/** Puntos reales (uno por observación, coloreados por deportista) y recta de regresión en el rango observado de X. */
export function AnalysisScatter({
  groups,
  line,
  xLabel,
  yLabel,
  xIsDate,
  yIsDate,
  formatDate,
}: {
  groups: ScatterGroup[];
  line: { x: number; y: number }[] | null;
  xLabel: string;
  yLabel: string;
  xIsDate?: boolean;
  yIsDate?: boolean;
  formatDate: (day: number) => string;
}) {
  const tick = (isDate?: boolean) => (v: number | string) => (isDate ? formatDate(Number(v)) : fmt(Number(v), Math.abs(Number(v)) >= 10 ? 0 : 2));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const datasets: any[] = groups.map((g, i) => ({
    type: 'scatter',
    label: g.label,
    data: g.points,
    backgroundColor: PALETTE[i % PALETTE.length],
    borderColor: PALETTE[i % PALETTE.length],
    pointRadius: 4,
    order: 1,
  }));
  if (line)
    datasets.push({
      type: 'line',
      label: 'Recta de regresión',
      data: line,
      borderColor: INK,
      borderWidth: 1.5,
      borderDash: [5, 4],
      pointRadius: 0,
      pointHitRadius: 0,
      tension: 0,
      order: 0,
    });
  return (
    <Chart
      type="scatter"
      data={{ datasets }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { type: 'linear', title: { display: true, text: xLabel, font: FONT }, ticks: { callback: tick(xIsDate) } },
          y: { title: { display: true, text: yLabel, font: FONT }, ticks: { callback: tick(yIsDate) } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10, font: FONT } },
          tooltip: {
            filter: (item) => (item.dataset as { type?: string }).type !== 'line',
            callbacks: {
              label: (c) => {
                const p = c.raw as { x: number; y: number; origin: string };
                const fx = xIsDate ? formatDate(p.x) : fmt(p.x, 3);
                const fy = yIsDate ? formatDate(p.y) : fmt(p.y, 3);
                return [p.origin, `X = ${fx} · Y = ${fy}`];
              },
            },
          },
        },
      }}
    />
  );
}

/* ---------- Análisis científico · evolución: media grupal, banda ±1 DE y sujetos individuales ---------- */
const BAND_FILL = 'rgba(31,94,255,.14)';
const SUBJECT_GREY = '#9aa3ad';

export interface TrendGroupPoint {
  x: number;
  n: number;
  mean: number;
  sd: number | null;
  lower: number | null;
  upper: number | null;
}
export interface TrendSubject {
  label: string;
  /** Índice del deportista (color estable con la dispersión). */
  colorIndex: number;
  points: { x: number; y: number; n: number }[];
}

/**
 * Eje X = variable que agrupa (Nº de sesión, tiempo o fecha). Línea central = media grupal; área sombreada = ±1 DE
 * entre sujetos (solo donde hay ≥ 2 sujetos); líneas finas = cada deportista (color propio o gris).
 */
export function GroupTrendChart({
  group,
  subjects,
  showMean,
  showBand,
  showSubjects,
  colorSubjects,
  xLabel,
  yLabel,
  xIsDate,
  formatDate,
}: {
  group: TrendGroupPoint[];
  subjects: TrendSubject[];
  showMean: boolean;
  showBand: boolean;
  showSubjects: boolean;
  colorSubjects: boolean;
  xLabel: string;
  yLabel: string;
  xIsDate?: boolean;
  formatDate: (day: number) => string;
}) {
  const fx = (v: number) => (xIsDate ? formatDate(v) : fmt(v, Number.isInteger(v) ? 0 : 2));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const datasets: any[] = [];
  if (showBand) {
    datasets.push(
      {
        type: 'line',
        label: 'Media + 1 DE',
        data: group.map((g) => ({ x: g.x, y: g.upper })),
        borderColor: 'transparent',
        backgroundColor: BAND_FILL,
        pointRadius: 0,
        pointHitRadius: 0,
        fill: '+1',
        spanGaps: false,
        tension: 0,
        order: 3,
        band: true,
      },
      {
        type: 'line',
        label: 'Media − 1 DE',
        data: group.map((g) => ({ x: g.x, y: g.lower })),
        borderColor: 'transparent',
        backgroundColor: BAND_FILL,
        pointRadius: 0,
        pointHitRadius: 0,
        fill: false,
        spanGaps: false,
        tension: 0,
        order: 3,
        band: true,
      },
    );
  }
  if (showMean)
    datasets.push({
      type: 'line',
      label: 'Media grupal',
      data: group.map((g) => ({ x: g.x, y: g.mean, n: g.n, sd: g.sd })),
      borderColor: INK,
      backgroundColor: INK,
      borderWidth: 2.5,
      pointRadius: 4,
      tension: 0,
      order: 0,
    });
  if (showSubjects)
    for (const s of subjects) {
      const c = colorSubjects ? PALETTE[s.colorIndex % PALETTE.length] : SUBJECT_GREY;
      datasets.push({
        type: 'line',
        label: s.label,
        data: s.points,
        borderColor: c,
        backgroundColor: c,
        borderWidth: 1.25,
        pointRadius: 3,
        tension: 0,
        order: 1,
      });
    }
  return (
    <Chart
      type="line"
      data={{ datasets }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'nearest', intersect: false },
        scales: {
          x: { type: 'linear', title: { display: true, text: xLabel, font: FONT }, ticks: { callback: (v) => fx(Number(v)), ...(xIsDate ? {} : { precision: 0 }) } },
          y: { title: { display: true, text: yLabel, font: FONT } },
        },
        plugins: {
          legend: {
            position: 'bottom',
            labels: { boxWidth: 10, font: FONT, filter: (item, data) => !(data.datasets[item.datasetIndex!] as { band?: boolean }).band },
          },
          tooltip: {
            filter: (item) => !(item.dataset as { band?: boolean }).band,
            callbacks: {
              title: (items) => (items.length ? `${xLabel}: ${fx((items[0].raw as { x: number }).x)}` : ''),
              label: (c) => {
                const p = c.raw as { x: number; y: number; n: number; sd?: number | null };
                if (c.dataset.label === 'Media grupal')
                  return `Media grupal: ${fmt(p.y, 3)} · DE ${p.sd != null ? fmt(p.sd, 3) : 'N/A'} · ${p.n} sujeto${p.n === 1 ? '' : 's'}`;
                return `${c.dataset.label}: ${fmt(p.y, 3)}${p.n > 1 ? ` (media de ${p.n} observaciones)` : ''}`;
              },
            },
          },
        },
      }}
    />
  );
}

/* ---------- CMJ · historial de la temporada ---------- */
const CMJ_YELLOW = '#d4a106';
const CMJ_GREEN = '#12945a';
export const CMJ_LEVEL_COLOR: Record<string, string> = { green: CMJ_GREEN, yellow: CMJ_YELLOW };

export interface CmjHistoryPoint {
  label: string;
  validMean: number | null;
  max: number | null;
  histMean: number | null;
  level: string | null;
}

export function CmjHistoryChart({ points }: { points: CmjHistoryPoint[] }) {
  const pointColor = points.map((p) => (p.level && CMJ_LEVEL_COLOR[p.level]) || INK);
  return (
    <Chart
      type="line"
      data={{
        labels: points.map((p) => p.label),
        datasets: [
          {
            label: 'Altura media válida (cm)',
            data: points.map((p) => p.validMean),
            borderColor: INK,
            backgroundColor: pointColor,
            pointBorderColor: pointColor,
            pointRadius: 6,
            borderWidth: 1.5,
            spanGaps: true,
            tension: 0,
          },
          {
            label: 'Media histórica (cm)',
            data: points.map((p) => p.histMean),
            borderColor: ACCENT,
            backgroundColor: ACCENT,
            borderDash: [5, 4],
            pointRadius: 0,
            borderWidth: 1.5,
            spanGaps: true,
            tension: 0,
          },
          {
            label: 'Altura máxima (cm)',
            data: points.map((p) => p.max),
            borderColor: PRE_GREY,
            backgroundColor: PRE_GREY,
            pointRadius: 3,
            borderWidth: 1,
            spanGaps: true,
            tension: 0,
          },
        ],
      }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { title: { display: true, text: 'Registro habitual (fecha · ciclo)', font: FONT } },
          y: { title: { display: true, text: 'Altura (cm)', font: FONT } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10, font: FONT } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 1)}` } },
        },
      }}
    />
  );
}

/* ---------- CMJ-fatiga · curva de recuperación ---------- */
export function RecoveryChart({
  points,
  reference,
}: {
  points: { time: number; height: number | null; recovery: number | null }[];
  reference: number | null;
}) {
  const sorted = [...points].sort((a, b) => a.time - b.time);
  const times = sorted.map((p) => p.time);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const datasets: any[] = [
    {
      type: 'line',
      label: 'Altura (cm)',
      data: sorted.map((p) => ({ x: p.time, y: p.height, recovery: p.recovery })),
      borderColor: INK,
      backgroundColor: ACCENT,
      pointRadius: 5,
      borderWidth: 1.5,
      spanGaps: true,
      tension: 0,
    },
  ];
  if (reference != null && times.length)
    datasets.push({
      type: 'line',
      label: 'Referencia: CMJ habitual del día (cm)',
      data: [
        { x: Math.min(0, ...times), y: reference },
        { x: Math.max(...times), y: reference },
      ],
      borderColor: POS,
      borderDash: [5, 4],
      borderWidth: 1.5,
      pointRadius: 0,
      pointHitRadius: 0,
      tension: 0,
      reference: true,
    });
  return (
    <Chart
      type="line"
      data={{ datasets }}
      options={{
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { type: 'linear', title: { display: true, text: 'Tiempo (s)', font: FONT } },
          y: { title: { display: true, text: 'Altura (cm)', font: FONT } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10, font: FONT } },
          tooltip: {
            filter: (item) => !(item.dataset as { reference?: boolean }).reference,
            callbacks: {
              title: (items) => (items.length ? `${fmt((items[0].raw as { x: number }).x, 1)} s` : ''),
              label: (c) => {
                const p = c.raw as { y: number | null; recovery: number | null };
                return `Altura ${fmt(p.y, 1)} cm · recuperación ${p.recovery != null ? `${fmt(p.recovery, 1)} %` : 'N/A'}`;
              },
            },
          },
        },
      }}
    />
  );
}
