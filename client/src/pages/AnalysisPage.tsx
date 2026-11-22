import { useEffect, useMemo, useState } from 'react';
import { api, type AnalysisDataDTO } from '../api.ts';
import { Shell } from '../App.tsx';
import { EXERCISES, EXERCISE_KEYS, type ExerciseKey } from '../../../shared/exercises.ts';
import {
  buildObservations,
  dayToDate,
  LEVEL_LABEL,
  selectPairs,
  VARIABLES,
  variableLabel,
  type AnalysisFilters,
  type Level,
} from '../../../shared/analysis.ts';
import { describe, linearRegression, MIN_REGRESSION_N, type Descriptives } from '../../../shared/stats.ts';
import { fmt } from '../format.ts';
import { AnalysisScatter, type ScatterGroup } from '../components/charts.tsx';

const DEFAULTS: Record<Level, { x: string; y: string }> = {
  rep: { x: 'load', y: 'velocity' },
  series: { x: 'load', y: 'vl_series' },
  session: { x: 'load', y: 'v1' },
};

const KIND_LABEL = { training: 'Entrenamiento', pre: 'Pre-test', post: 'Post-test' } as const;

interface Config {
  level: Level;
  x: string;
  y: string;
  filters: AnalysisFilters;
}

/** Selección múltiple compacta con casillas; ninguna marcada = todas. */
function MultiCheck<T extends string | number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T[];
  onChange: (v: T[]) => void;
}) {
  return (
    <fieldset className="filter">
      <legend>
        {label} <span className="muted-small">{value.length === 0 ? '(todos)' : `(${value.length})`}</span>
      </legend>
      {options.length === 0 && <span className="muted-small">Sin datos</span>}
      {options.map((o) => (
        <label key={String(o.value)} className="check-inline">
          <input
            type="checkbox"
            checked={value.includes(o.value)}
            onChange={(e) => onChange(e.target.checked ? [...value, o.value] : value.filter((v) => v !== o.value))}
          />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

export function AnalysisPage() {
  const [exercise, setExercise] = useState<ExerciseKey>('squat');
  const [data, setData] = useState<AnalysisDataDTO | null | undefined>(undefined);
  const [level, setLevel] = useState<Level>('rep');
  const [x, setX] = useState(DEFAULTS.rep.x);
  const [y, setY] = useState(DEFAULTS.rep.y);
  const [seasons, setSeasons] = useState<number[]>([]);
  const [cycles, setCycles] = useState<number[]>([]);
  const [persons, setPersons] = useState<number[]>([]);
  const [kinds, setKinds] = useState<('pre' | 'post' | 'training')[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [config, setConfig] = useState<Config | null>(null);

  useEffect(() => {
    setData(undefined);
    setConfig(null);
    setSeasons([]);
    setCycles([]);
    setPersons([]);
    api.analysisData(exercise).then(setData).catch(() => setData(null));
  }, [exercise]);

  const vt = EXERCISES[exercise].velocityVariable;
  const vars = VARIABLES.filter((v) => v.levels.includes(level));
  const labelOf = useMemo(() => Object.fromEntries(VARIABLES.map((v) => [v.key, variableLabel(v, vt)])), [vt]);

  // Opciones de filtro a partir de los datos reales.
  const opts = useMemo(() => {
    const uniq = <T,>(arr: T[], key: (t: T) => string | number) => [...new Map(arr.map((t) => [key(t), t])).values()];
    const a = data?.athletes ?? [];
    return {
      seasons: uniq(a, (r) => r.season_id).map((r) => ({ value: r.season_id, label: r.season_name })),
      cycles: uniq(a.filter((r) => seasons.length === 0 || seasons.includes(r.season_id)), (r) => r.cycle_id).map((r) => ({
        value: r.cycle_id,
        label: `${r.cycle_name} · ${r.season_name}`,
      })),
      persons: uniq(a, (r) => r.person_id).map((r) => ({ value: r.person_id, label: r.person_name })),
    };
  }, [data, seasons]);

  function changeLevel(l: Level) {
    setLevel(l);
    setX(DEFAULTS[l].x);
    setY(DEFAULTS[l].y);
  }

  function analyze() {
    setConfig({
      level,
      x,
      y,
      filters: {
        seasonIds: seasons.length ? seasons : null,
        cycleIds: cycles.length ? cycles : null,
        personIds: persons.length ? persons : null,
        kinds: kinds.length ? kinds : null,
        from: from || null,
        to: to || null,
      },
    });
  }

  // Observaciones por nivel: solo se recalculan si cambian los datos o el nivel.
  const observations = useMemo(() => (data && config ? buildObservations(data, config.level) : null), [data, config?.level]);

  // Resultado del análisis: solo se recalcula al pulsar ANALIZAR (cambia `config`) o si cambian los datos.
  const result = useMemo(() => {
    if (!config || !observations) return null;
    const ds = selectPairs(observations, config.x, config.y, config.filters, labelOf);
    const reg = linearRegression(ds.xs, ds.ys);
    const groupsMap = new Map<number, ScatterGroup>();
    ds.obs.forEach((o, i) => {
      const g = groupsMap.get(o.athlete.person_id) ?? { label: o.athlete.person_name, points: [] };
      g.points.push({ x: ds.xs[i], y: ds.ys[i], origin: o.origin });
      groupsMap.set(o.athlete.person_id, g);
    });
    let line: { x: number; y: number }[] | null = null;
    if (reg.ok) {
      const lo = Math.min(...ds.xs);
      const hi = Math.max(...ds.xs);
      line = [
        { x: lo, y: reg.a + reg.b * lo },
        { x: hi, y: reg.a + reg.b * hi },
      ];
    }
    return { ds, reg, groups: [...groupsMap.values()], line, dx: describe(ds.xs), dy: describe(ds.ys) };
  }, [config, observations, labelOf]);

  const xDef = config ? VARIABLES.find((v) => v.key === config.x)! : null;
  const yDef = config ? VARIABLES.find((v) => v.key === config.y)! : null;

  return (
    <Shell crumbs={[{ label: 'Análisis científico' }]}>
      <h2>Análisis científico</h2>
      <p className="sub">
        Relación entre dos variables con los datos reales almacenados. Un ejercicio por análisis · velocidad del ejercicio: <b>{vt}</b>.
      </p>

      <div className="card">
        <div className="analysis-controls">
          <label>
            Ejercicio
            <select value={exercise} onChange={(e) => setExercise(e.target.value as ExerciseKey)}>
              {EXERCISE_KEYS.map((k) => (
                <option key={k} value={k}>
                  {EXERCISES[k].name} ({EXERCISES[k].velocityVariable})
                </option>
              ))}
            </select>
          </label>
          <label>
            Nivel de observación
            <select value={level} onChange={(e) => changeLevel(e.target.value as Level)}>
              {(Object.keys(LEVEL_LABEL) as Level[]).map((l) => (
                <option key={l} value={l}>
                  {LEVEL_LABEL[l]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Variable X
            <select value={x} onChange={(e) => setX(e.target.value)}>
              {vars.map((v) => (
                <option key={v.key} value={v.key}>
                  {variableLabel(v, vt)}
                  {v.secondary ? ' · secundaria' : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            Variable Y
            <select value={y} onChange={(e) => setY(e.target.value)}>
              {vars.map((v) => (
                <option key={v.key} value={v.key}>
                  {variableLabel(v, vt)}
                  {v.secondary ? ' · secundaria' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="analysis-filters">
          <MultiCheck label="Temporada" options={opts.seasons} value={seasons} onChange={setSeasons} />
          <MultiCheck label="Ciclo" options={opts.cycles} value={cycles} onChange={setCycles} />
          <MultiCheck label="Deportista" options={opts.persons} value={persons} onChange={setPersons} />
          {level !== 'session' && (
            <MultiCheck
              label="Tipo de sesión"
              options={(['training', 'pre', 'post'] as const).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
              value={kinds}
              onChange={setKinds}
            />
          )}
          <fieldset className="filter">
            <legend>Fechas</legend>
            <label className="check-inline">
              Desde <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label className="check-inline">
              Hasta <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
          </fieldset>
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn" onClick={analyze} disabled={!data || x === y}>
            ANALIZAR
          </button>
          {x === y && <span className="muted-small">Elige dos variables distintas.</span>}
          {data === null && <span className="muted-small">No se pudieron cargar los datos.</span>}
          {data && (
            <span className="muted-small">
              Datos disponibles: {data.reps.length} repeticiones · {data.series.length} series · {data.sessions.length} sesiones de seguimiento.
            </span>
          )}
        </div>
      </div>

      {result && config && xDef && yDef && (
        <>
          <div className="card">
            <h4>
              {labelOf[config.y]} frente a {labelOf[config.x]} · nivel: {LEVEL_LABEL[config.level].toLowerCase()}
            </h4>
            <div className="stats">
              <div className="stat">
                <div className="k">N (pares válidos)</div>
                <div className="v">{result.ds.obs.length}</div>
              </div>
              <div className="stat">
                <div className="k">Descartados</div>
                <div className="v">{result.ds.candidates - result.ds.obs.length}</div>
              </div>
              <div className="stat">
                <div className="k">R²</div>
                <div className="v">{result.reg.ok ? fmt(result.reg.r2, 4) : 'N/A'}</div>
              </div>
              <div className="stat">
                <div className="k">r de Pearson</div>
                <div className="v">{result.reg.ok ? fmt(result.reg.r, 3) : 'N/A'}</div>
              </div>
            </div>
            {result.reg.ok ? (
              <div className="eq">
                Y = {fmt(result.reg.a, 5)} {result.reg.b < 0 ? '−' : '+'} {fmt(Math.abs(result.reg.b), 5)} · X
                {xDef.isDate ? '  (X en días)' : ''}
              </div>
            ) : (
              <div className="warn">{result.reg.reason} Se muestran los puntos y los estadísticos descriptivos sin recta de regresión.</div>
            )}
            {result.ds.obs.length === 0 ? (
              <div className="empty">No hay pares válidos con estas variables y filtros.</div>
            ) : (
              <div className="chartbox" style={{ height: 380 }}>
                <AnalysisScatter
                  groups={result.groups}
                  line={result.line}
                  xLabel={labelOf[config.x]}
                  yLabel={labelOf[config.y]}
                  xIsDate={xDef.isDate}
                  yIsDate={yDef.isDate}
                  formatDate={dayToDate}
                />
              </div>
            )}
            <div className="note">
              {result.reg.ok && result.reg.r2 != null
                ? `El modelo lineal Y = a + b·X explica el ${fmt(result.reg.r2 * 100, 1)} % de la varianza de Y en las ${result.ds.obs.length} observaciones seleccionadas. `
                : ''}
              Resultado descriptivo de asociación: no implica que una variable cause cambios en la otra. Cada punto es una observación real
              (pasa el cursor para ver su procedencia); no se eliminan valores extremos ni se interpolan puntos.
              {result.groups.length > 1 && ' Hay observaciones de varios deportistas (un color por deportista); la recta se ajusta con todas ellas.'}
            </div>
          </div>

          <div className="card">
            <h4>Estadísticos descriptivos (pares válidos)</h4>
            <div className="tablewrap">
              <table>
                <thead>
                  <tr>
                    <th>Variable</th>
                    <th>N</th>
                    <th>Media</th>
                    <th>Desviación estándar</th>
                    <th>CV (%)</th>
                    <th>Mínimo</th>
                    <th>Máximo</th>
                  </tr>
                </thead>
                <tbody>
                  <DescRow name={`X · ${labelOf[config.x]}`} d={result.dx} isDate={xDef.isDate} />
                  <DescRow name={`Y · ${labelOf[config.y]}`} d={result.dy} isDate={yDef.isDate} />
                </tbody>
              </table>
            </div>
            <div className="note">
              Desviación estándar muestral (n − 1). CV (%) = DE / media · 100; N/A si la media es ≤ 0 o hay menos de 2 valores. La regresión
              exige al menos {MIN_REGRESSION_N} pares y variabilidad en X.
            </div>
            {result.ds.discarded.length > 0 && (
              <>
                <h4 style={{ marginTop: 14 }}>Observaciones descartadas</h4>
                <ul className="note" style={{ paddingLeft: 18 }}>
                  {result.ds.discarded.map((d) => (
                    <li key={d.reason}>
                      {d.count} · {d.reason}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </>
      )}
    </Shell>
  );
}

function DescRow({ name, d, isDate }: { name: string; d: Descriptives; isDate?: boolean }) {
  const v = (x: number | null, dec = 3) => (x == null ? 'N/A' : isDate ? dayToDate(Math.round(x)) : fmt(x, dec));
  return (
    <tr>
      <td>{name}</td>
      <td className="num">{d.n}</td>
      <td className="num">{v(d.mean)}</td>
      <td className="num">{d.sd == null ? 'N/A' : `${fmt(d.sd, 3)}${isDate ? ' días' : ''}`}</td>
      <td className="num">{isDate ? 'N/A' : d.cv == null ? 'N/A' : fmt(d.cv, 1)}</td>
      <td className="num">{v(d.min)}</td>
      <td className="num">{v(d.max)}</td>
    </tr>
  );
}
