import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type SeasonDTO } from '../api.ts';
import { Loading, NotFound, Shell } from '../App.tsx';
import { InlineRename } from '../components/InlineRename.tsx';

/** Ciclos de una temporada (numeración propia de cada temporada). */
export function SeasonPage() {
  const seasonId = Number(useParams().seasonId);
  const [season, setSeason] = useState<SeasonDTO | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    setSeason(undefined);
    if (!Number.isInteger(seasonId) || seasonId <= 0) return setSeason(null);
    api.season(seasonId).then(setSeason).catch(() => setSeason(null));
  }, [seasonId]);

  async function createCycle() {
    if (busy || !season) return;
    setBusy(true);
    try {
      await api.createCycle(season.id);
      setSeason(await api.season(season.id));
    } finally {
      setBusy(false);
    }
  }

  async function deleteSeason() {
    if (!season || busy) return;
    setBusy(true);
    try {
      const s = await api.seasonDeleteSummary(season.id);
      const r = s.records;
      const msg =
        `¿Eliminar la «${s.season.name}» completa?

` +
        `Se borrarán de forma permanente:
` +
        `· ${s.cycles} ciclo(s) de entrenamiento
` +
        `· ${s.athletes} deportista(s) en sus ciclos (en todos los ejercicios)
` +
        `· ${r.test_points} par(es) carga-velocidad de Pre-test y Post-test
` +
        `· ${r.sessions} sesión(es) de seguimiento
` +
        `· ${r.status_entries} registro(s) del estado del deportista
` +
        `· ${r.imported_series} serie(s) importada(s) de T-Force
` +
        `· ${r.cmj_sessions} registro(s) CMJ habitual y ${r.cmj_fatigue_tests} prueba(s) CMJ-fatiga

` +
        `Las demás temporadas no se modifican. Esta acción no se puede deshacer.`;
      if (!window.confirm(msg)) return;
      await api.deleteSeason(s.season.id, s.season.year);
      navigate('/', { replace: true });
    } finally {
      setBusy(false);
    }
  }

  if (season === undefined) return <Loading />;
  if (season === null) return <NotFound message="Temporada no encontrada." />;

  return (
    <Shell crumbs={[{ label: season.name }]}>
      <InlineRename
        value={season.name}
        label="Nombre de la temporada"
        style={{ marginBottom: 4 }}
        onSave={async (name) => {
          const s = await api.renameSeason(season.id, name);
          setSeason((cur) => (cur ? { ...cur, name: s.name } : cur));
        }}
      />
      <p className="sub">Selecciona un ciclo para acceder a sus ejercicios y deportistas.</p>
      <div className="grid">
        {(season.cycles ?? []).map((c) => {
          const n = c.athlete_count ?? 0;
          return (
            <Link key={c.id} className="tile" to={`/ciclo/${c.id}`}>
              <div>
                <h3>{c.name}</h3>
                <div className="meta">
                  3 ejercicios · {n} deportista{n === 1 ? '' : 's'}
                </div>
              </div>
              <div>
                <span className="badge">Abrir</span>
              </div>
            </Link>
          );
        })}
        <button className="tile new" onClick={createCycle} disabled={busy}>
          <div>
            <div className="plus">+</div>
            Crear nuevo ciclo de entrenamiento
          </div>
        </button>
      </div>
      <div style={{ marginTop: 28, display: 'flex' }}>
        <button className="btn danger" onClick={deleteSeason} disabled={busy}>
          Eliminar temporada
        </button>
      </div>
    </Shell>
  );
}
