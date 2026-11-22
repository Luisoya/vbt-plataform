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
  extraLine,
}: {
  curve: ChartCurve;
  vt: string;
  label?: string;
  reference?: ChartCurve & { label: string };
  /** Curva adicional (p. ej., el modelo polinómico de la comparación), dibujada solo en el rango observado. */
  extraLine?: { label: string; data: { x: number; y: number }[] } | null;
}) {
  const datasets = [
    ...curveDatasets(curve, reference ? (label ?? '') : '', 'main'),
    ...(reference ? curveDatasets(reference, reference.label, 'reference') : []),
    ...(extraLine
      ? [
          {
            type: 'line',
            label: extraLine.label,
            data: extraLine.data,
            borderColor: POS,
            borderWidth: 2,
            pointRadius: 0,
            pointHitRadius: 0,
            tension: 0,
            order: 3,
          },
        ]
      : []),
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
