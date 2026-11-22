import { useEffect, useMemo, useState } from 'react';
import { api, type SeriesDetailDTO, type SessionDetailDTO } from '../api.ts';
import { fmt } from '../format.ts';
import { seriesVelocityLoss } from '../../../shared/calc.ts';
import { RepChart } from './charts.tsx';

/** Caché por sesión: desplegar de nuevo no vuelve a consultar el servidor (se invalida al recargar la ficha). */
const cache = new Map<string, SessionDetailDTO>();

const ROLE_LABEL: Record<string, string> = {
  'main-first': 'serie principal 1 · resume la sesión (V1 y V2)',
  main: 'serie principal',
  other: 'aproximación / otra',
  curve: 'curva del test',
  excluded: 'excluida de la curva',
};

/**
 * Panel desplegable de una sesión del seguimiento (v2.1). Se carga solo al abrirlo.
 * Muestra las series principales una debajo de otra (la 1.ª es la que resume la fila) y, aparte, las demás series.
 */
export function SessionDetail({ athleteId, sessionId }: { athleteId: number; sessionId: number }) {
  const key = `${athleteId}:${sessionId}`;
  const [data, setData] = useState<SessionDetailDTO | null | undefined>(cache.get(key));
  const [showOthers, setShowOthers] = useState(false);

  useEffect(() => {
    if (cache.has(key)) return;
    let alive = true;
    api
      .sessionDetail(athleteId, sessionId)
      .then((d) => {
        cache.set(key, d);
        if (alive) setData(d);
      })
      .catch(() => alive && setData(null));
    return () => {
      alive = false;
    };
  }, [athleteId, sessionId, key]);

  if (data === undefined) return <div className="detail-empty">Cargando detalle…</div>;
  if (data === null) return <div className="detail-empty">No se pudo cargar el detalle de la sesión.</div>;
  if (!data.has_detail) return <div className="detail-empty">{data.reason}</div>;

  const main = data.series.filter((s) => s.role === 'main-first' || s.role === 'main');
  const others = data.series.filter((s) => !(s.role === 'main-first' || s.role === 'main'));
  // Sin serie principal (p. ej., un test): se muestran todas como principales.
  const primary = main.length ? main : data.series;
  const secondary = main.length ? others : [];

  return (
    <div className="session-detail">
      {data.order_uncertain && (
        <div className="warn">Dos o más series comparten la misma hora en el nombre del archivo: su orden de ejecución no se puede asegurar.</div>
      )}
      {primary.map((s, i) => (
        <SeriesBlock key={s.id} s={s} index={i + 1} vt={data.velocity_type} />
      ))}
      {secondary.length > 0 && (
        <>
          <button className="btn ghost small" onClick={() => setShowOthers((v) => !v)}>
            {showOthers ? 'Ocultar' : 'Mostrar'} las demás series de la sesión ({secondary.length})
          </button>
          {showOthers && secondary.map((s) => <SeriesBlock key={s.id} s={s} index={null} vt={data.velocity_type} />)}
        </>
      )}
    </div>
  );
}

function SeriesBlock({ s, index, vt }: { s: SeriesDetailDTO; index: number | null; vt: 'VMP' | 'VMAX' }) {
  const vl = useMemo(() => seriesVelocityLoss(s.reps.map((r) => r.velocity_ms)), [s.reps]);
  const time = s.series_datetime.slice(11, 19);
  const title = index != null ? `Serie ${index}` : `Serie ${s.series_order} de la sesión`;
  return (
    <div className="series-block">
      <div className="series-head">
        <b>{title}</b>
        <span>{fmt(s.load_kg, 1)} kg</span>
        <span>{s.reps.length || s.rep_count} rep.</span>
        <span>{time}</span>
        <span className="src-tag" style={{ marginLeft: 0 }}>{ROLE_LABEL[s.role] ?? s.role}</span>
        <span className="muted-small" title={s.file_name}>orden {s.series_order} en la sesión</span>
      </div>
      {!s.has_reps ? (
        <div className="detail-empty">Serie importada antes de la versión 2.1: sin repeticiones individuales.</div>
      ) : (
        <div className="series-grid">
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Rep.</th>
                  <th>Carga (kg)</th>
                  <th>{vt} (m/s)</th>
                  <th>Pérdida de velocidad (%)</th>
                </tr>
              </thead>
              <tbody>
                {s.reps.map((r, i) => (
                  <tr key={r.rep_number} className={i === vl.bestIndex ? 'row-selected' : undefined}>
                    <td className="num">{r.rep_number}</td>
                    <td className="num">{fmt(r.load_kg, 1)}</td>
                    <td className="num">{fmt(r.velocity_ms, 3)}</td>
                    <td className="num">{vl.losses[i] != null ? `${fmt(vl.losses[i], 1)} %` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="note">
              Pérdida de la serie (última rep.): <b>{vl.seriesLoss != null ? `${fmt(vl.seriesLoss, 1)} %` : '—'}</b> · máxima:{' '}
              {vl.maxLoss != null ? `${fmt(vl.maxLoss, 1)} %` : '—'}
              {vl.invalidCount > 0 && ` · ${vl.invalidCount} repetición(es) sin ${vt} válida (sin porcentaje)`}
            </div>
          </div>
          <div className="chartbox small">
            <RepChart reps={s.reps} losses={vl.losses} bestIndex={vl.bestIndex} vt={vt} />
          </div>
        </div>
      )}
    </div>
  );
}

/** Vacía la caché (tras importar o borrar sesiones). */
export function clearSessionDetailCache() {
  cache.clear();
}
