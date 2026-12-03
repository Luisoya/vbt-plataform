import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { fmt, fmtSigned, isInvalidNum, parseNum } from '../format.ts';
import type { ExerciseConfig } from '../../../shared/exercises.ts';
import type { SessionRow, TestState } from '../pages/ExercisePage.tsx';
import { computeTest } from '../model.ts';
import { effortIndex, velocityLossPercent } from '../../../shared/calc.ts';
import { TrackingChart, V1V2Chart, type TrackingPoint } from './charts.tsx';
import { SessionDetail } from './SessionDetail.tsx';

/** Por encima de este Índice de Esfuerzo la fila se marca en rojo. */
const EFFORT_INDEX_ALERT = 20;

export function TrackingTab(props: {
  ex: ExerciseConfig;
  athleteId: number;
  pre: TestState;
  sessions: SessionRow[];
  update: (fn: (rows: SessionRow[]) => SessionRow[]) => void;
}) {
  const { ex, athleteId, pre, sessions, update } = props;
  const vt = ex.velocityVariable;
  const [focusId, setFocusId] = useState<number | null>(null);
  // Paneles desplegables independientes (v2.1): abrir una sesión no altera las demás.
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  // El panel desplegado ocupa el ancho visible de la tabla (que puede desplazarse en horizontal).
  const wrapRef = useRef<HTMLDivElement>(null);
  const [wrapWidth, setWrapWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWrapWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const toggle = (id: number) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Referencia: SIEMPRE la curva del pre-test de este deportista.
  // (sentadilla y press de banca: curva polinómica carga-velocidad; remo tumbado: regresión VMAX ~ %1RM).
  const preCalc = useMemo(() => computeTest(ex, pre), [ex, pre]);
  const valid = preCalc.validCurve;

  const rows: (TrackingPoint & { vl: number | null; ei: number | null; slowInvalid: boolean })[] = sessions.map((s, i) => {
    const load = parseNum(s.load);
    const vel = parseNum(s.v1);
    const slow = parseNum(s.v2);
    const ref = preCalc.velocityAt(load);
    // Diferencia = V1 (rep. más rápida) − velocidad de referencia del pre-test para esa carga.
    const diff = ref != null && vel != null && vel > 0 ? vel - ref : null;
    return {
      label: s.label.trim() || `Sesión ${i + 1}`,
      load,
      vel,
      ref,
      diff,
      pct: diff != null && ref != null && ref > 0 ? (diff / ref) * 100 : null,
      // Pérdida de velocidad en la serie e Índice de Esfuerzo (Rodríguez-Rosell et al., 2018).
      vl: velocityLossPercent(vel, slow),
      ei: effortIndex(vel, slow),
      slowInvalid: vel != null && slow != null && slow > vel,
    };
  });

  async function addRow() {
    const label = `Sesión ${sessions.length + 1}`;
    const s = await api.addSession(athleteId, label);
    update((r) => [...r, { id: s.id, label, load: '', v1: '', v2: '', source: 'manual' }]);
    setFocusId(s.id);
  }

  function edit(id: number, field: 'label' | 'load' | 'v1' | 'v2', value: string) {
    update((r) => r.map((s) => (s.id === id ? { ...s, [field]: value } : s)));
    api.saveSession(
      athleteId,
      id,
      field === 'label'
        ? { label_or_date: value }
        : field === 'load'
          ? { load_kg: parseNum(value) }
          : field === 'v1'
            ? { v1_ms: parseNum(value) }
            : { v2_ms: parseNum(value) },
    );
  }

  async function remove(id: number) {
    await api.deleteSession(athleteId, id);
    update((r) => r.filter((s) => s.id !== id));
  }

  const noCurve = <div className="empty" style={{ padding: 18 }}>El gráfico aparecerá cuando exista una curva de pre-test válida.</div>;

  return (
    <>
      {valid ? (
        <div className="eq">
          Referencia (pre-test): {preCalc.equation} · R² = {fmt(preCalc.r2, 4)}
        </div>
      ) : (
        <div className="warn">
          {ex.model === 'row-fixed'
            ? 'No hay regresión VMAX ~ %1RM del pre-test: hacen falta el 1RM medido y al menos 3 pares con 3 %1RM distintos.'
            : 'No hay una curva de pre-test válida (se necesitan al menos 3 cargas distintas y una curva decreciente).'}{' '}
          Introduce los datos del pre-test para calcular la velocidad de referencia y las diferencias.
        </div>
      )}

      <div className="card">
        <h4>Evolución de la diferencia de {vt} respecto al pre-test (m/s)</h4>
        {valid ? (
          <div className="chartbox">
            <TrackingChart points={rows} vt={vt} />
          </div>
        ) : (
          noCurve
        )}
        <div className="note">
          Diferencia = V1 ({vt} de la repetición más rápida de la serie principal) − {vt} de referencia del pre-test para esa misma carga.
          Valores positivos: la carga se mueve más rápido que en la referencia inicial.
        </div>
      </div>

      <div className="card">
        <h4>Evolución de la diferencia de {vt} respecto al pre-test (%)</h4>
        {valid ? (
          <div className="chartbox">
            <TrackingChart points={rows} vt={vt} relative />
          </div>
        ) : (
          noCurve
        )}
        <div className="note">
          Diferencia relativa (%) = (V1 − {vt} de referencia del pre-test) / {vt} de referencia del pre-test · 100.
        </div>
      </div>

      <div className="card">
        <h4>Evolución de V1 y V2 ({vt})</h4>
        {sessions.length ? (
          <div className="chartbox">
            <V1V2Chart points={rows.map((r, i) => ({ label: r.label, load: r.load, v1: r.vel, v2: parseNum(sessions[i].v2) }))} vt={vt} />
          </div>
        ) : (
          <div className="empty" style={{ padding: 18 }}>El gráfico aparecerá cuando haya sesiones registradas.</div>
        )}
        <div className="note">Cada punto es una sesión, en orden de registro; en la etiqueta se ve la fecha y la carga principal.</div>
      </div>

      <div className="card">
        <h4>Sesiones de entrenamiento</h4>
        <div className="tablewrap" ref={wrapRef}>
          <table>
            <thead>
              <tr>
                <th aria-label="Detalle de la sesión" />
                <th>Fecha / sesión</th>
                <th>Carga absoluta (kg)</th>
                <th>V1 · {vt} rep. más rápida (m/s)</th>
                <th>V2 · {vt} última rep. (m/s)</th>
                <th>Pérdida de velocidad (%)</th>
                <th>Índice de esfuerzo</th>
                <th>Diferencia respecto al pre-test (%)</th>
                <th>{vt} referencia pre-test (m/s)</th>
                <th aria-label="Eliminar" />
              </tr>
            </thead>
            <tbody>
              {sessions.length === 0 ? (
                <tr>
                  <td colSpan={10} className="empty" style={{ padding: 18 }}>Aún no hay sesiones registradas.</td>
                </tr>
              ) : (
                sessions.map((s, i) => {
                  const r = rows[i];
                  const alert = r.ei != null && r.ei > EFFORT_INDEX_ALERT;
                  const isOpen = open.has(s.id);
                  return (
                    <Fragment key={s.id}>
                    <tr
                      className={alert ? 'row-alert' : undefined}
                      title={alert ? `Índice de esfuerzo superior a ${EFFORT_INDEX_ALERT}` : undefined}
                    >
                      <td>
                        <button
                          className="x expand"
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? 'Cerrar' : 'Ver'} el detalle de series y repeticiones de la fila ${i + 1}`}
                          title={isOpen ? 'Cerrar detalle' : 'Ver series y repeticiones'}
                          onClick={() => toggle(s.id)}
                        >
                          {isOpen ? '▾' : '▸'}
                        </button>
                      </td>
                      <td>
                        <input
                          type="text"
                          aria-label={`Fecha o sesión fila ${i + 1}`}
                          value={s.label}
                          placeholder="dd/mm/aaaa o Sesión n"
                          onChange={(e) => edit(s.id, 'label', e.target.value)}
                        />
                        {s.source === 'tforce' && <span className="src-tag" title="Importada de T-Force">T-Force</span>}
                      </td>
                      <td>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`Carga absoluta (kg) fila ${i + 1}`}
                          className={isInvalidNum(s.load) ? 'invalid' : ''}
                          value={s.load}
                          ref={(el) => {
                            if (el && focusId === s.id) {
                              el.focus();
                              setFocusId(null);
                            }
                          }}
                          onChange={(e) => edit(s.id, 'load', e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`V1 ${vt} repetición más rápida (m/s) fila ${i + 1}`}
                          className={isInvalidNum(s.v1) ? 'invalid' : ''}
                          value={s.v1}
                          onChange={(e) => edit(s.id, 'v1', e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`V2 ${vt} última repetición (m/s) fila ${i + 1}`}
                          title={r.slowInvalid ? 'V2 (última repetición) no puede ser mayor que V1 (repetición más rápida)' : undefined}
                          className={isInvalidNum(s.v2) || r.slowInvalid ? 'invalid' : ''}
                          value={s.v2}
                          onChange={(e) => edit(s.id, 'v2', e.target.value)}
                        />
                      </td>
                      <td className="num">{r.vl != null ? `${fmt(r.vl, 1)} %` : '—'}</td>
                      <td className="num">{fmt(r.ei, 1)}</td>
                      <td className="num">
                        <span className={r.pct == null ? '' : r.pct >= 0 ? 'pos' : 'neg'}>
                          {r.pct != null ? `${fmtSigned(r.pct, 1)} %` : '—'}
                        </span>
                      </td>
                      <td className="num">{fmt(r.ref, 3)}</td>
                      <td>
                        <button className="x" title="Eliminar sesión" aria-label={`Eliminar sesión ${i + 1}`} onClick={() => remove(s.id)}>
                          ×
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="detail-row">
                        <td colSpan={10}>
                          <div className="detail-sticky" style={wrapWidth ? { width: wrapWidth - 28 } : undefined}>
                            <SessionDetail athleteId={athleteId} sessionId={s.id} />
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 10 }}>
          <button className="btn ghost" onClick={addRow}>+ Añadir sesión</button>
        </div>
        <div className="note">
          Pulsa ▸ en una sesión para ver sus series y repeticiones (pérdida de velocidad de cada repetición respecto a la más rápida de su serie). V1 = {vt} de la repetición más rápida y V2 = {vt} de la última repetición (orden real) de la primera de las tres series
          principales. Pérdida de velocidad (%) = (V1 − V2) / V1 · 100. Índice de esfuerzo = V1 (m/s) ×
          pérdida de velocidad (%); las filas con un índice superior a {EFFORT_INDEX_ALERT} se marcan en rojo. Rodríguez-Rosell D et al.
          (2018). Effort Index as a Novel Variable for Monitoring the Level of Effort During Resistance Exercises. J Strength Cond Res
          32(8):2139-2153.
          {ex.velocityVariable !== 'VMP' &&
            ` Nota: el índice se definió y validó con la VMP en sentadilla y press de banca; aquí se calcula con la ${vt}.`}
        </div>
      </div>
    </>
  );
}
