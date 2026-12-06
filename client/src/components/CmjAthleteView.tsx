/**
 * Ficha de un deportista del ejercicio CMJ: Registro habitual · Historial y variabilidad · CMJ-fatiga.
 * Solo se guardan los datos medidos (fechas, alturas, tiempos); todos los resultados se calculan con shared/cmj.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type CmjDataDTO } from '../api.ts';
import { fmt, fmtSigned, isInvalidNum, numToInput, parseNum } from '../format.ts';
import {
  CMJ_CHANGE_LABEL,
  CMJ_MAX_JUMPS,
  CMJ_MIN_HISTORY,
  DEFAULT_FATIGUE_TIMES,
  cmjHistory,
  fatigueReference,
  recoveryPercent,
  type CmjHistoryRow,
} from '../../../shared/cmj.ts';
import { CmjHistoryChart, RecoveryChart } from './charts.tsx';

export const CMJ_TABS = [
  { slug: 'registro-habitual', label: 'Registro habitual' },
  { slug: 'historial', label: 'Historial y variabilidad' },
  { slug: 'cmj-fatiga', label: 'CMJ-fatiga' },
] as const;
type CmjTabSlug = (typeof CMJ_TABS)[number]['slug'];

/* ---------- Estado editable (texto tal como se escribe) ---------- */
interface HabitualRow { id: number; date: string; position: number; heights: string[] }
interface FatiguePointRow { id: number; time: string; height: string }
interface FatigueTestRow { id: number; date: string; position: number; points: FatiguePointRow[] }

/** Registro de la temporada (de este u otros ciclos de la misma persona) para el historial. */
interface SeasonEntry { id: number; date: string; cycleNumber: number; cycleName: string; position: number; heights: (number | null)[]; own: boolean }

const pad = (n: number) => String(n).padStart(2, '0');
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const shortDate = (d: string) => (d ? d.split('-').reverse().join('/') : '—');
const parseHeights = (h: string[]) => h.map(parseNum);

const TIMES_KEY = 'cmj-fatigue-times';
const DEFAULT_TIMES_TEXT = DEFAULT_FATIGUE_TIMES.join('; ');
/** «5; 10; 15» → [5, 10, 15] (se admite coma decimal). null si algún valor no es válido. */
function parseTimes(text: string): number[] | null {
  const parts = text.split(/[;\s]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const out = parts.map(parseNum);
  return out.every((t): t is number => t != null && t >= 0) ? out : null;
}

export function CmjAthleteView({
  athleteId,
  tabSlug,
  base,
  onDelete,
}: {
  athleteId: number;
  tabSlug: CmjTabSlug;
  base: string;
  onDelete: () => void;
}) {
  const [data, setData] = useState<CmjDataDTO | null | undefined>(undefined);
  const [rows, setRows] = useState<HabitualRow[]>([]);
  const [tests, setTests] = useState<FatigueTestRow[]>([]);

  useEffect(() => {
    api
      .cmj(athleteId)
      .then((d) => {
        setData(d);
        setRows(d.sessions.map((s) => ({ id: s.id, date: s.session_date, position: s.position, heights: s.heights.map(numToInput) })));
        setTests(
          d.fatigue.map((t) => ({
            id: t.id,
            date: t.test_date,
            position: t.position,
            points: t.points.map((p) => ({ id: p.id, time: numToInput(p.time_s), height: numToInput(p.height_cm) })),
          })),
        );
      })
      .catch(() => setData(null));
  }, [athleteId]);

  // Historial de la temporada: registros de la misma persona en otros ciclos (del servidor) + los de esta ficha (en edición).
  const season = useMemo(() => {
    if (!data) return { entries: [] as SeasonEntry[], byId: new Map<number, CmjHistoryRow>() };
    const others: SeasonEntry[] = data.history
      .filter((h) => h.athlete_id !== athleteId)
      .map((h) => ({ id: h.id, date: h.session_date, cycleNumber: h.cycle_number, cycleName: h.cycle_name, position: h.position, heights: h.heights, own: false }));
    const mine: SeasonEntry[] = rows.map((r) => ({
      id: r.id,
      date: r.date,
      cycleNumber: data.cycle.number,
      cycleName: data.cycle.name,
      position: r.position,
      heights: parseHeights(r.heights),
      own: true,
    }));
    const entries = [...others, ...mine].sort(
      (a, b) => a.date.localeCompare(b.date) || a.cycleNumber - b.cycleNumber || a.position - b.position || a.id - b.id,
    );
    const byId = new Map(cmjHistory(entries.map((e) => ({ id: e.id, heights: e.heights }))).map((r) => [r.id, r]));
    return { entries, byId };
  }, [data, rows, athleteId]);

  if (data === undefined) return <div className="card empty">Cargando…</div>;
  if (data === null) return <div className="card empty">No se pudieron cargar los datos CMJ del deportista.</div>;

  return (
    <>
      <div className="subtabs-row">
        <div className="subtabs" role="tablist" aria-label="Pestañas del deportista">
          {CMJ_TABS.map((t) => (
            <Link key={t.slug} role="tab" aria-selected={t.slug === tabSlug} className={`subtab ${t.slug === tabSlug ? 'active' : ''}`} to={`${base}/${t.slug}`}>
              {t.label}
            </Link>
          ))}
        </div>
        <button className="btn danger" onClick={onDelete}>Eliminar deportista</button>
      </div>
      {tabSlug === 'registro-habitual' && <HabitualTab athleteId={athleteId} rows={rows} setRows={setRows} history={season.byId} seasonName={data.season.name} />}
      {tabSlug === 'historial' && <HistoryTab entries={season.entries} history={season.byId} seasonName={data.season.name} />}
      {tabSlug === 'cmj-fatiga' && <FatigueTab athleteId={athleteId} tests={tests} setTests={setTests} habitual={rows} />}
    </>
  );
}

/* ============================== Leyenda del cambio significativo ============================== */
function ChangeLegend() {
  return (
    <div className="cmj-legend">
      <span className="chip chip-green">Verde · {CMJ_CHANGE_LABEL.green} (subida &gt; 2 × CV histórico)</span>
      <span className="chip chip-yellow">Amarillo · {CMJ_CHANGE_LABEL.yellow} (|diferencia| &gt; 1 × CV histórico, también las bajadas)</span>
      <span className="chip">Sin resaltar · {CMJ_CHANGE_LABEL.none}</span>
    </div>
  );
}

const levelClass = (h: CmjHistoryRow | undefined) => (h?.level === 'green' ? 'cmj-green' : h?.level === 'yellow' ? 'cmj-yellow' : undefined);

/* ============================== Registro habitual ============================== */
function HabitualTab({
  athleteId,
  rows,
  setRows,
  history,
  seasonName,
}: {
  athleteId: number;
  rows: HabitualRow[];
  setRows: (fn: (r: HabitualRow[]) => HabitualRow[]) => void;
  history: Map<number, CmjHistoryRow>;
  seasonName: string;
}) {
  async function addRow() {
    const s = await api.addCmjSession(athleteId, today());
    setRows((r) => [...r, { id: s.id, date: s.session_date, position: s.position, heights: Array(CMJ_MAX_JUMPS).fill('') }]);
  }
  function editDate(id: number, date: string) {
    setRows((r) => r.map((x) => (x.id === id ? { ...x, date } : x)));
    if (date) api.saveCmjSession(athleteId, id, { session_date: date });
  }
  function editHeight(id: number, i: number, value: string) {
    const row = rows.find((x) => x.id === id);
    if (!row) return;
    const next = row.heights.map((h, j) => (j === i ? value : h));
    setRows((r) => r.map((x) => (x.id === id ? { ...x, heights: next } : x)));
    api.saveCmjSession(athleteId, id, { heights: parseHeights(next) });
  }
  async function remove(id: number) {
    await api.deleteCmjSession(athleteId, id);
    setRows((r) => r.filter((x) => x.id !== id));
  }

  return (
    <div className="card">
      <h4>Registro habitual CMJ</h4>
      <ChangeLegend />
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Fecha</th>
              {Array.from({ length: CMJ_MAX_JUMPS }, (_, i) => (
                <th key={i}>Salto {i + 1} (cm)</th>
              ))}
              <th>Altura media válida (cm)</th>
              <th>Altura máxima (cm)</th>
              <th>SD (cm)</th>
              <th>CV (%)</th>
              <th>Media histórica (cm)</th>
              <th>CV histórico (%)</th>
              <th>Diferencia (%)</th>
              <th>Interpretación</th>
              <th aria-label="Eliminar" />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={CMJ_MAX_JUMPS + 10} className="empty" style={{ padding: 18 }}>Aún no hay registros CMJ.</td>
              </tr>
            ) : (
              rows.map((r, idx) => {
                const h = history.get(r.id);
                const st = h?.stats;
                return (
                  <tr key={r.id} className={levelClass(h)}>
                    <td>
                      <input type="date" className="date-input" aria-label={`Fecha del registro ${idx + 1}`} value={r.date} onChange={(e) => editDate(r.id, e.target.value)} />
                    </td>
                    {r.heights.map((v, i) => (
                      <td key={i}>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`Salto ${i + 1} (cm) del registro ${idx + 1}`}
                          className={isInvalidNum(v) || (parseNum(v) != null && (parseNum(v) as number) <= 0) ? 'invalid' : ''}
                          value={v}
                          onChange={(e) => editHeight(r.id, i, e.target.value)}
                        />
                      </td>
                    ))}
                    {st && st.ok ? (
                      <>
                        <td className="num" title={st.removed.length ? `Eliminados: ${st.removed.map((x) => fmt(x, 1)).join(' y ')} cm` : 'Media de los 3 saltos'}>
                          <b>{fmt(st.validMean, 1)}</b>
                        </td>
                        <td className="num">{fmt(st.max, 1)}</td>
                        <td className="num">{fmt(st.sd, 2)}</td>
                        <td className="num">{fmt(st.cv, 1)}</td>
                      </>
                    ) : (
                      <td colSpan={4} className="muted-small">{st && !st.ok ? st.reason : '—'}</td>
                    )}
                    <td className="num">{fmt(h?.histMean, 1)}</td>
                    <td className="num">{fmt(h?.histCv, 1)}</td>
                    <td className="num">{h?.diffPct != null ? `${fmtSigned(h.diffPct, 1)} %` : '—'}</td>
                    <td className="muted-small">{h?.level ? CMJ_CHANGE_LABEL[h.level] : '—'}</td>
                    <td>
                      <button className="x" title="Eliminar registro" aria-label={`Eliminar registro ${idx + 1}`} onClick={() => remove(r.id)}>
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <div style={{ marginTop: 10 }}>
        <button className="btn ghost" onClick={addRow}>+ Añadir registro</button>
      </div>
      <div className="note">
        Introduce 3 o 5 saltos. Altura media válida: con 5 saltos se eliminan el mayor y el menor y se promedian los 3 restantes; con 3, media de
        los 3. Altura máxima = mayor salto de la sesión. SD = desviación típica muestral (n − 1) de los 3 saltos usados. CV (%) = SD / altura
        media válida × 100. Historial: registros de esta persona en la {seasonName} (todos sus ciclos) hasta esta sesión incluida; media
        histórica = media de las alturas medias válidas; CV histórico = media de los CV. Diferencia (%) = (altura media válida − media
        histórica) / media histórica × 100, comparada con el CV histórico (mínimo {CMJ_MIN_HISTORY} sesiones válidas).
      </div>
    </div>
  );
}

/* ============================== Historial y variabilidad ============================== */
function HistoryTab({ entries, history, seasonName }: { entries: SeasonEntry[]; history: Map<number, CmjHistoryRow>; seasonName: string }) {
  const valid = entries.filter((e) => history.get(e.id)?.stats.ok);
  const last = valid.length ? history.get(valid[valid.length - 1].id)! : null;
  const multiCycle = new Set(entries.map((e) => e.cycleNumber)).size > 1;
  const label = (e: SeasonEntry) => `${shortDate(e.date)}${multiCycle ? ` · C${e.cycleNumber}` : ''}`;
  return (
    <>
      <div className="card">
        <h4>Historial acumulado · {seasonName}</h4>
        <div className="stats">
          <div className="stat">
            <div className="k">Sesiones válidas</div>
            <div className="v">{valid.length}</div>
          </div>
          <div className="stat">
            <div className="k">Media histórica (cm)</div>
            <div className="v">{fmt(last?.histMean, 1)}</div>
          </div>
          <div className="stat">
            <div className="k">CV histórico (%)</div>
            <div className="v">{fmt(last?.histCv, 1)}</div>
          </div>
          <div className="stat">
            <div className="k">Último cambio</div>
            <div className="v" style={{ fontSize: 14 }}>{last?.level ? CMJ_CHANGE_LABEL[last.level] : '—'}</div>
          </div>
        </div>
        {valid.length ? (
          <div className="chartbox">
            <CmjHistoryChart
              points={valid.map((e) => {
                const h = history.get(e.id)!;
                return {
                  label: label(e),
                  validMean: h.stats.ok ? h.stats.validMean : null,
                  max: h.stats.ok ? h.stats.max : null,
                  histMean: h.histMean,
                  level: h.level,
                };
              })}
            />
          </div>
        ) : (
          <div className="empty" style={{ padding: 18 }}>El gráfico aparecerá cuando haya registros válidos (3 o 5 saltos).</div>
        )}
        <div className="note">
          Cada punto es un registro habitual válido; su color indica el cambio respecto a la media histórica (verde: claramente relevante,
          amarillo: probablemente real). La línea discontinua es la media histórica acumulada hasta cada registro.
        </div>
      </div>
      <div className="card">
        <h4>Variabilidad individual</h4>
        <ChangeLegend />
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Ciclo</th>
                <th>Nº de saltos</th>
                <th>Altura media válida (cm)</th>
                <th>Altura máxima (cm)</th>
                <th>SD (cm)</th>
                <th>CV intrasujeto (%)</th>
                <th>Media histórica (cm)</th>
                <th>CV histórico (%)</th>
                <th>Diferencia (%)</th>
                <th>Interpretación</th>
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={11} className="empty" style={{ padding: 18 }}>Aún no hay registros en la temporada.</td>
                </tr>
              ) : (
                entries.map((e) => {
                  const h = history.get(e.id)!;
                  const st = h.stats;
                  return (
                    <tr key={e.id} className={levelClass(h)}>
                      <td>{shortDate(e.date)}</td>
                      <td>{e.cycleName}</td>
                      <td className="num">{st.n}</td>
                      {st.ok ? (
                        <>
                          <td className="num"><b>{fmt(st.validMean, 1)}</b></td>
                          <td className="num">{fmt(st.max, 1)}</td>
                          <td className="num">{fmt(st.sd, 2)}</td>
                          <td className="num">{fmt(st.cv, 1)}</td>
                        </>
                      ) : (
                        <td colSpan={4} className="muted-small">{st.reason}</td>
                      )}
                      <td className="num">{fmt(h.histMean, 1)}</td>
                      <td className="num">{fmt(h.histCv, 1)}</td>
                      <td className="num">{h.diffPct != null ? `${fmtSigned(h.diffPct, 1)} %` : '—'}</td>
                      <td className="muted-small">{h.level ? CMJ_CHANGE_LABEL[h.level] : '—'}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="note">
          Incluye los registros habituales de esta persona en todos los ciclos de la {seasonName}. El historial se actualiza automáticamente al
          añadir o modificar registros.
        </div>
      </div>
    </>
  );
}

/* ============================== CMJ-fatiga ============================== */
function FatigueTab({
  athleteId,
  tests,
  setTests,
  habitual,
}: {
  athleteId: number;
  tests: FatigueTestRow[];
  setTests: (fn: (t: FatigueTestRow[]) => FatigueTestRow[]) => void;
  habitual: HabitualRow[];
}) {
  const [timesText, setTimesText] = useState(() => (typeof localStorage !== 'undefined' && localStorage.getItem(TIMES_KEY)) || DEFAULT_TIMES_TEXT);
  const times = parseTimes(timesText);
  const refs = useMemo(() => habitual.map((h) => ({ id: h.id, date: h.date, position: h.position, heights: parseHeights(h.heights) })), [habitual]);

  function changeTimes(v: string) {
    setTimesText(v);
    if (parseTimes(v)) localStorage.setItem(TIMES_KEY, v);
  }
  async function addTest() {
    if (!times) return;
    const t = await api.addFatigueTest(athleteId, today(), times);
    setTests((list) => [
      ...list,
      { id: t.id, date: t.test_date, position: t.position, points: t.points.map((p) => ({ id: p.id, time: numToInput(p.time_s), height: '' })) },
    ]);
  }
  const updateTest = (id: number, fn: (t: FatigueTestRow) => FatigueTestRow) => setTests((list) => list.map((t) => (t.id === id ? fn(t) : t)));
  function editDate(id: number, date: string) {
    updateTest(id, (t) => ({ ...t, date }));
    if (date) api.saveFatigueTest(athleteId, id, date);
  }
  function editPoint(testId: number, pointId: number, field: 'time' | 'height', value: string) {
    updateTest(testId, (t) => ({ ...t, points: t.points.map((p) => (p.id === pointId ? { ...p, [field]: value } : p)) }));
    api.saveFatiguePoint(athleteId, pointId, field === 'time' ? { time_s: parseNum(value) } : { height_cm: parseNum(value) });
  }
  async function addPoint(testId: number) {
    const p = await api.addFatiguePoint(athleteId, testId, null);
    updateTest(testId, (t) => ({ ...t, points: [...t.points, { id: p.id, time: '', height: '' }] }));
  }
  async function removePoint(testId: number, pointId: number) {
    await api.deleteFatiguePoint(athleteId, pointId);
    updateTest(testId, (t) => ({ ...t, points: t.points.filter((p) => p.id !== pointId) }));
  }
  async function removeTest(id: number) {
    if (!window.confirm('¿Eliminar esta prueba de fatiga y todos sus saltos? Esta acción no se puede deshacer.')) return;
    await api.deleteFatigueTest(athleteId, id);
    setTests((list) => list.filter((t) => t.id !== id));
  }

  return (
    <>
      <div className="card">
        <h4>Nueva prueba CMJ-fatiga</h4>
        <div className="v1rm" style={{ marginTop: 0 }}>
          <span className="unit">
            Tiempos de medición (s):
            <input type="text" style={{ width: 180 }} aria-label="Tiempos de medición en segundos" className={times ? '' : 'invalid'} value={timesText} onChange={(e) => changeTimes(e.target.value)} />
          </span>
          <button className="btn ghost" onClick={() => changeTimes(DEFAULT_TIMES_TEXT)}>Restablecer 5; 10; 15</button>
          <button className="btn" onClick={addTest} disabled={!times}>+ Nueva prueba de fatiga</button>
        </div>
        <div className="note">
          Separa los tiempos con «;» (por defecto 5; 10; 15 s). Un único salto por instante temporal. Referencia = altura media válida del último
          CMJ habitual registrado el mismo día (bloque de monitorización previo al entrenamiento). Recuperación (%) = altura / referencia × 100.
          Los tiempos de cada prueba se pueden modificar, añadir o eliminar.
        </div>
      </div>
      {tests.length === 0 && <div className="card empty">Aún no hay pruebas de fatiga.</div>}
      {tests.map((t, ti) => {
        const ref = fatigueReference(t.date, refs);
        const pts = t.points.map((p) => {
          const time = parseNum(p.time);
          const height = parseNum(p.height);
          return { ...p, timeNum: time, heightNum: height, recovery: ref.ok ? recoveryPercent(height, ref.height) : null };
        });
        const chartPts = pts.filter((p) => p.timeNum != null && p.timeNum >= 0).map((p) => ({ time: p.timeNum as number, height: p.heightNum, recovery: p.recovery }));
        return (
          <div className="card" key={t.id}>
            <div className="subtabs-row" style={{ marginBottom: 10 }}>
              <h4 style={{ margin: 0 }}>Prueba de fatiga {ti + 1}</h4>
              <input type="date" className="date-input" aria-label={`Fecha de la prueba de fatiga ${ti + 1}`} value={t.date} onChange={(e) => editDate(t.id, e.target.value)} />
              <button className="btn danger" onClick={() => removeTest(t.id)}>Eliminar prueba</button>
            </div>
            {ref.ok ? (
              <div className="eq">Referencia (CMJ habitual del día): {fmt(ref.height, 1)} cm</div>
            ) : (
              <div className="warn">Sin referencia: {ref.reason}. Registra el CMJ habitual de ese día para calcular la recuperación.</div>
            )}
            <div className="two">
              <div>
                <table>
                  <thead>
                    <tr>
                      <th>Tiempo (s)</th>
                      <th>Altura (cm)</th>
                      <th>Recuperación (%)</th>
                      <th aria-label="Eliminar" />
                    </tr>
                  </thead>
                  <tbody>
                    {pts.map((p, i) => (
                      <tr key={p.id}>
                        <td>
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Tiempo (s) fila ${i + 1}`}
                            className={isInvalidNum(p.time) || (p.timeNum != null && p.timeNum < 0) ? 'invalid' : ''}
                            value={p.time}
                            onChange={(e) => editPoint(t.id, p.id, 'time', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Altura (cm) fila ${i + 1}`}
                            className={isInvalidNum(p.height) || (p.heightNum != null && p.heightNum <= 0) ? 'invalid' : ''}
                            value={p.height}
                            onChange={(e) => editPoint(t.id, p.id, 'height', e.target.value)}
                          />
                        </td>
                        <td className="num">{p.recovery != null ? `${fmt(p.recovery, 1)} %` : '—'}</td>
                        <td>
                          <button className="x" title="Eliminar instante" aria-label={`Eliminar instante ${i + 1}`} onClick={() => removePoint(t.id, p.id)}>
                            ×
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ marginTop: 10 }}>
                  <button className="btn ghost" onClick={() => addPoint(t.id)}>+ Añadir tiempo</button>
                </div>
              </div>
              <div>
                {chartPts.some((p) => p.height != null) ? (
                  <div className="chartbox">
                    <RecoveryChart points={chartPts} reference={ref.ok ? ref.height : null} />
                  </div>
                ) : (
                  <div className="empty" style={{ padding: 18 }}>La curva de recuperación aparecerá al introducir las alturas.</div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}
