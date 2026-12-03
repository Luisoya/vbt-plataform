import { useMemo } from 'react';
import type { StatusEntryDTO } from '../api.ts';
import { fmt, fmtSigned } from '../format.ts';
import type { ExerciseConfig } from '../../../shared/exercises.ts';
import { statusDifferencePercent } from '../../../shared/calc.ts';
import type { TestState } from '../pages/ExercisePage.tsx';
import { computeTest } from '../model.ts';

/**
 * Estado del deportista: ¿cómo llega hoy respecto a su nivel inicial (Pre-test de este ciclo)?
 * Por sesión, una entrada por carga con la velocidad más alta registrada a esa carga.
 */
export function StatusTab({ ex, pre, entries }: { ex: ExerciseConfig; pre: TestState; entries: StatusEntryDTO[] }) {
  const vt = ex.velocityVariable;
  const preCalc = useMemo(() => computeTest(ex, pre), [ex, pre]);

  const sessions = useMemo(() => {
    const map = new Map<string, StatusEntryDTO[]>();
    for (const e of entries) map.set(e.session_datetime, [...(map.get(e.session_datetime) ?? []), e]);
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [entries]);

  const dateLabel = (iso: string) => {
    const [d, t] = iso.split('T');
    const [y, m, dd] = d.split('-');
    return `${dd}/${m}/${y}${t ? ` · ${t.slice(0, 5)}` : ''}`;
  };

  return (
    <>
      <div className="card">
        <h4>¿Cómo llega hoy respecto a su nivel inicial?</h4>
        <div className="note" style={{ marginTop: 0 }}>
          Diferencia (%) = ({vt} actual − {vt} de referencia del Pre-test) / {vt} de referencia × 100.{' '}
          {ex.model === 'row-fixed'
            ? 'Referencia del remo: regresión individual VMAX ~ %1RM del Pre-test con %1RM = 100 · carga / 1RM medido, solo dentro del rango de %1RM del Pre-test (no se extrapola).'
            : 'Referencia: curva individual del Pre-test, solo dentro del rango de cargas del Pre-test (no se extrapola).'}{' '}
          Indica cuánto más rápido o más lento se movió el deportista con esa carga respecto a su referencia; no es una medida absoluta de
          preparación física y una diferencia positiva no significa siempre mejor rendimiento.
        </div>
      </div>

      {sessions.length === 0 ? (
        <div className="card empty">
          Aún no hay sesiones. Se rellenan al importar sesiones de entrenamiento con el botón «IMPORTAR SESIÓN T-FORCE».
        </div>
      ) : (
        sessions.map(([dt, list]) => (
          <div className="card" key={dt}>
            <h4>Sesión del {dateLabel(dt)}</h4>
            <div className="tablewrap">
              <table>
                <thead>
                  <tr>
                    <th>Carga (kg)</th>
                    <th>Mejor {vt} (m/s)</th>
                    <th>{vt} de referencia Pre-test (m/s)</th>
                    <th>Diferencia (%)</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((e) => {
                    const ref = preCalc.statusReference(e.load_kg);
                    const diff = ref.ok ? statusDifferencePercent(e.best_velocity_ms, ref.velocity) : null;
                    const cls = diff == null ? '' : diff > 0 ? 'cell-pos' : diff < 0 ? 'cell-neg' : '';
                    return (
                      <tr key={e.id}>
                        <td className="num">{fmt(e.load_kg, 1)}</td>
                        <td className="num">{fmt(e.best_velocity_ms, 3)}</td>
                        <td className="num">{ref.ok ? fmt(ref.velocity, 3) : '—'}</td>
                        {ref.ok ? (
                          <td className={`num ${cls}`}>{fmtSigned(diff, 1)} %</td>
                        ) : (
                          <td style={{ color: 'var(--muted)' }}>sin referencia: {ref.reason}</td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}
    </>
  );
}
