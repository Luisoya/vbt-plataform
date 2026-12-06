import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type CycleDTO } from '../api.ts';
import { Loading, NotFound, Shell, cycleCrumbs } from '../App.tsx';
import { EXERCISES, EXERCISE_KEYS, exerciseTag } from '../../../shared/exercises.ts';
import { InlineRename } from '../components/InlineRename.tsx';

export function CyclePage() {
  const cycleId = Number(useParams().cycleId);
  const navigate = useNavigate();
  const [cycle, setCycle] = useState<CycleDTO | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setCycle(undefined);
    if (!Number.isInteger(cycleId) || cycleId <= 0) return setCycle(null);
    api.cycle(cycleId).then(setCycle).catch(() => setCycle(null));
  }, [cycleId]);

  if (cycle === undefined) return <Loading />;
  if (cycle === null) return <NotFound message="Ciclo no encontrado." />;

  async function deleteCycle() {
    if (!cycle || busy) return;
    setBusy(true);
    try {
      const s = await api.deleteSummary(cycle.id);
      const r = s.records;
      const msg =
        `¿Eliminar el «${s.cycle.name}» de la ${s.season.name}?\n\n` +
        `Se borrarán de forma permanente:\n` +
        `· ${s.athletes} deportista(s) de este ciclo (en todos los ejercicios)\n` +
        `· ${r.test_points} par(es) carga-velocidad de Pre-test y Post-test\n` +
        `· ${r.sessions} sesión(es) de seguimiento\n` +
        `· ${r.status_entries} registro(s) del estado del deportista\n` +
        `· ${r.imported_series} serie(s) importada(s) de T-Force\n` +
        `· ${r.cmj_sessions} registro(s) CMJ habitual y ${r.cmj_fatigue_tests} prueba(s) CMJ-fatiga\n\n` +
        `Las demás temporadas y ciclos no se modifican. Esta acción no se puede deshacer.`;
      if (!window.confirm(msg)) return;
      await api.deleteCycle(s.cycle.id, s.season.id);
      navigate(`/temporada/${s.season.id}`, { replace: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell crumbs={cycleCrumbs(cycle)}>
      <div className="subtabs-row" style={{ marginBottom: 4 }}>
        <InlineRename
          value={cycle.name}
          label="Nombre del ciclo"
          onSave={async (name) => {
            const c = await api.renameCycle(cycle.id, name);
            setCycle((cur) => (cur ? { ...cur, name: c.name } : cur));
          }}
        />
        <a className="btn red" href={api.exportUrl(cycle.id)} download style={{ marginLeft: 'auto' }}>
          EXPORTAR CICLO
        </a>
      </div>
      <p className="sub">
        {cycle.season?.name} · Selecciona un ejercicio.
      </p>
      <div className="grid">
        {EXERCISE_KEYS.map((k) => {
          const ex = EXERCISES[k];
          const n = cycle.counts?.[k] ?? 0;
          return (
            <Link key={k} className="tile" to={`/ciclo/${cycle.id}/${ex.slug}`}>
              <div>
                <h3>{ex.name}</h3>
                <div className="meta">
                  {n} deportista{n === 1 ? '' : 's'}
                </div>
              </div>
              <div>
                <span className="badge">{exerciseTag(ex)}</span>
              </div>
            </Link>
          );
        })}
      </div>
      <div style={{ marginTop: 28, display: 'flex' }}>
        <button className="btn danger" onClick={deleteCycle} disabled={busy}>
          Eliminar ciclo
        </button>
      </div>
    </Shell>
  );
}
