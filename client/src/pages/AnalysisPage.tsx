import { useEffect, useMemo, useState } from 'react';
import { api, type AnalysisDataDTO } from '../api.ts';
import { Shell } from '../App.tsx';
import { EXERCISES, EXERCISE_KEYS, exerciseTag, type ExerciseKey } from '../../../shared/exercises.ts';
import {
  buildObservations,
  dayToDate,
  groupingVariables,
  LEVEL_LABEL,
  LEVELS_BY_KIND,
  selectPairs,
  VARIABLES,
  variableLabel,
  variablesFor,
  type AnalysisFilters,
  type Level,
} from '../../../shared/analysis.ts';
import { describe, groupTrend, linearRegression, MIN_REGRESSION_N, type Descriptives } from '../../../shared/stats.ts';
import { fmt } from '../format.ts';
import { AnalysisScatter, GroupTrendChart, type ScatterGroup, type TrendSubject } from '../components/charts.tsx';

/** Tipo de gráfico: dispersión X-Y con regresión (existente) o evolución con media y dispersión grupal (añadido). */
type Mode = 'scatter' | 'trend';
const MODE_LABEL: Record<Mode, string> = { scatter: 'Dispersión X-Y (regresión)', trend: 'Evolución (media y dispersión grupal)' };

const VBT_DEFAULTS: Record<Mode, { x: string; y: string }> = {
  scatter: { x: 'mean_intensity', y: 'mean_velocity' },
  trend: { x: 'session_number', y: 'mean_velocity' },
};
const DEFAULTS: Record<Level, Record<Mode, { x: string; y: string }>> = {
  session: VBT_DEFAULTS,
  all_series: VBT_DEFAULTS,
  series1: VBT_DEFAULTS,
  series2: VBT_DEFAULTS,
  series3: VBT_DEFAULTS,
  cmj_habitual: { scatter: { x: 'session_number', y: 'valid_mean' }, trend: { x: 'session_number', y: 'valid_mean' } },
  cmj_fatigue: { scatter: { x: 'time_s', y: 'recovery' }, trend: { x: 'time_s', y: 'recovery' } },
};

interface Config {
  level: Level;
  mode: Mode;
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
  const [level, setLevel] = useState<Level>('session');
  const [mode, setMode] = useState<Mode>('scatter');
  const [x, setX] = useState(DEFAULTS.session.scatter.x);
  const [y, setY] = useState(DEFAULTS.session.scatter.y);
  const [seasons, setSeasons] = useState<number[]>([]);
  const [cycles, setCycles] = useState<number[]>([]);
  const [persons, setPersons] = useState<number[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [config, setConfig] = useState<Config | null>(null);
  // Opciones de visualización de la evolución (se aplican al momento, sin volver a analizar).
  const [showMean, setShowMean] = useState(true);
  const [showBand, setShowBand] = useState(true);
  const [showSubjects, setShowSubjects] = useState(true);
  const [colorSubjects, setColorSubjects] = useState(true);

  const ex = EXERCISES[exercise];

  useEffect(() => {
    setData(undefined);
    setConfig(null);
    setSeasons([]);
    setCycles([]);
    setPersons([]);
    // Al cambiar de ejercicio solo se ofrecen sus niveles y variables (las VBT nunca aparecen con el CMJ).
    const l = LEVELS_BY_KIND[EXERCISES[exercise].kind][0];
    setLevel(l);
    setX(DEFAULTS[l][mode].x);
    setY(DEFAULTS[l][mode].y);
    api.analysisData(exercise).then(setData).catch(() => setData(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exercise]);

  const vt = ex.kind === 'vbt' ? ex.velocityVariable : null;
  const levels = LEVELS_BY_KIND[ex.kind];
  const xVars = mode === 'trend' ? groupingVariables(level) : variablesFor(level, 'x');
  const yVars = variablesFor(level, 'y');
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
    setX(DEFAULTS[l][mode].x);
    setY(DEFAULTS[l][mode].y);
  }

  function changeMode(m: Mode) {
    setMode(m);
    const xs = m === 'trend' ? groupingVariables(level) : variablesFor(level, 'x');
    if (!xs.some((v) => v.key === x)) setX(DEFAULTS[level][m].x);
  }

  function analyze() {
    setConfig({
      level,
      mode,
      x,
      y,
      filters: {
        seasonIds: seasons.length ? seasons : null,
        cycleIds: cycles.length ? cycles : null,
        personIds: persons.length ? persons : null,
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
    // Un color por deportista (mismo orden en la dispersión y en la evolución).
    const colorOf = new Map<number, number>();
    for (const o of ds.obs) if (!colorOf.has(o.athlete.person_id)) colorOf.set(o.athlete.person_id, colorOf.size);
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
    // Evolución: media grupal y DE entre sujetos para cada valor de X (Nº de sesión, tiempo o fecha).
    const trend = groupTrend(ds.obs.map((o, i) => ({ subject: o.athlete.person_id, x: ds.xs[i], y: ds.ys[i] })));
    const names = new Map(ds.obs.map((o) => [o.athlete.person_id, o.athlete.person_name]));
    const subjects: TrendSubject[] = [...trend.subjects.entries()].map(([pid, points]) => ({ label: names.get(pid) ?? '', colorIndex: colorOf.get(pid) ?? 0, points }));
    return { ds, reg, groups: [...groupsMap.values()], line, dx: describe(ds.xs), dy: describe(ds.ys), trend, subjects };
  }, [config, observations, labelOf]);

  const xDef = config ? VARIABLES.find((v) => v.key === config.x)! : null;
  const yDef = config ? VARIABLES.find((v) => v.key === config.y)! : null;
  const dataSummary = !data
    ? null
    : ex.kind === 'jump'
      ? `${data.cmj_sessions.length} registros habituales · ${data.cmj_fatigue.length} pruebas de fatiga.`
      : `${new Set(data.series.filter((s) => s.session_kind === 'training').map((s) => `${s.athlete_id}|${s.session_key}`)).size} sesiones de entrenamiento importadas · ${data.sessions.length} sesiones de seguimiento · ${data.reps.length} repeticiones.`;

  return (
    <Shell crumbs={[{ label: 'Análisis científico' }]}>
      <h2>Análisis científico</h2>
      <p className="sub">
        Relación entre variables con los datos reales almacenados. Un ejercicio por análisis
        {vt ? (
          <>
            {' '}· velocidad del ejercicio: <b>{vt}</b> · solo sesiones de entrenamiento (sin Pre-test ni Post-test)
          </>
        ) : (
          <> · CMJ: altura del salto (cm)</>
        )}
        .
      </p>

      <div className="card">
        <div className="analysis-controls">
          <label>
            Ejercicio
            <select value={exercise} onChange={(e) => setExercise(e.target.value as ExerciseKey)}>
              {EXERCISE_KEYS.map((k) => (
                <option key={k} value={k}>
                  {EXERCISES[k].name} ({exerciseTag(EXERCISES[k])})
                </option>
              ))}
            </select>
          </label>
          <label>
            Nivel de observación
            <select value={level} onChange={(e) => changeLevel(e.target.value as Level)}>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {LEVEL_LABEL[l]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tipo de gráfico
            <select value={mode} onChange={(e) => changeMode(e.target.value as Mode)}>
              {(Object.keys(MODE_LABEL) as Mode[]).map((m) => (
                <option key={m} value={m}>
                  {MODE_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Variable X{mode === 'trend' ? ' (agrupa la media)' : ''}
            <select value={x} onChange={(e) => setX(e.target.value)}>
              {xVars.map((v) => (
                <option key={v.key} value={v.key}>
                  {variableLabel(v, vt)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Variable Y
            <select value={y} onChange={(e) => setY(e.target.value)}>
              {yVars.map((v) => (
                <option key={v.key} value={v.key}>
                  {variableLabel(v, vt)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="analysis-filters">
          <MultiCheck label="Temporada" options={opts.seasons} value={seasons} onChange={setSeasons} />
          <MultiCheck label="Ciclo" options={opts.cycles} value={cycles} onChange={setCycles} />
          <MultiCheck label="Deportista" options={opts.persons} value={persons} onChange={setPersons} />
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
          {dataSummary && <span className="muted-small">Datos disponibles: {dataSummary}</span>}
        </div>
      </div>

      {result && config && xDef && yDef && config.mode === 'scatter' && (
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
      )}

      {result && config && xDef && yDef && config.mode === 'trend' && (
        <div className="card">
          <h4>
            Evolución de {labelOf[config.y]} por {labelOf[config.x].toLowerCase()} · nivel: {LEVEL_LABEL[config.level].toLowerCase()}
          </h4>
          <div className="stats">
            <div className="stat">
              <div className="k">N (observaciones válidas)</div>
              <div className="v">{result.ds.obs.length}</div>
            </div>
            <div className="stat">
              <div className="k">Deportistas</div>
              <div className="v">{result.subjects.length}</div>
            </div>
            <div className="stat">
              <div className="k">Valores de X</div>
              <div className="v">{result.trend.group.length}</div>
            </div>
            <div className="stat">
              <div className="k">Descartados</div>
              <div className="v">{result.ds.candidates - result.ds.obs.length}</div>
            </div>
          </div>
          <div className="trend-options">
            <label className="check-inline">
              <input type="checkbox" checked={showMean} onChange={(e) => setShowMean(e.target.checked)} /> Media grupal
            </label>
            <label className="check-inline">
              <input type="checkbox" checked={showBand} onChange={(e) => setShowBand(e.target.checked)} /> Banda de dispersión (±1 DE)
            </label>
            <label className="check-inline">
              <input type="checkbox" checked={showSubjects} onChange={(e) => setShowSubjects(e.target.checked)} /> Sujetos individuales
            </label>
            <label className="check-inline">
              <input type="checkbox" checked={colorSubjects} disabled={!showSubjects} onChange={(e) => setColorSubjects(e.target.checked)} /> Colorear deportistas
            </label>
          </div>
          {result.ds.obs.length === 0 ? (
            <div className="empty">No hay observaciones válidas con estas variables y filtros.</div>
          ) : (
            <div className="chartbox" style={{ height: 380 }}>
              <GroupTrendChart
                group={result.trend.group}
                subjects={result.subjects}
                showMean={showMean}
                showBand={showBand}
                showSubjects={showSubjects}
                colorSubjects={colorSubjects}
                xLabel={labelOf[config.x]}
                yLabel={labelOf[config.y]}
                xIsDate={xDef.isDate}
                formatDate={dayToDate}
              />
            </div>
          )}
          {result.subjects.length === 1 && <div className="warn">Solo hay un deportista: la media grupal coincide con sus valores y no hay banda de dispersión.</div>}
          <div className="note">
            Media grupal = Σ valor de los deportistas / nº de deportistas con dato en ese {labelOf[config.x].toLowerCase()}. Banda = media ± 1
            desviación típica muestral (n − 1) entre deportistas (solo con 2 o más). Si un deportista tiene varias observaciones con el mismo X
            (p. ej., la misma sesión en varios ciclos seleccionados), primero se promedian para que cuente una sola vez.
          </div>
        </div>
      )}

      {result && config && xDef && yDef && (
        <div className="card">
          {config.mode === 'scatter' ? (
            <>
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
            </>
          ) : (
            <>
              <h4>Media y dispersión grupal por {labelOf[config.x].toLowerCase()}</h4>
              <div className="tablewrap">
                <table>
                  <thead>
                    <tr>
                      <th>{labelOf[config.x]}</th>
                      <th>Nº de deportistas</th>
                      <th>Media grupal</th>
                      <th>DE entre deportistas</th>
                      <th>Media − 1 DE</th>
                      <th>Media + 1 DE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.trend.group.map((g) => (
                      <tr key={g.x}>
                        <td>{xDef.isDate ? dayToDate(g.x) : fmt(g.x, Number.isInteger(g.x) ? 0 : 2)}</td>
                        <td className="num">{g.n}</td>
                        <td className="num">{fmt(g.mean, 3)}</td>
                        <td className="num">{g.sd == null ? 'N/A' : fmt(g.sd, 3)}</td>
                        <td className="num">{g.lower == null ? 'N/A' : fmt(g.lower, 3)}</td>
                        <td className="num">{g.upper == null ? 'N/A' : fmt(g.upper, 3)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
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
