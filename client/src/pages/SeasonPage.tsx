import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type SeasonDTO } from '../api.ts';
import { Loading, NotFound, Shell } from '../App.tsx';

/** Ciclos de una temporada (numeración propia de cada temporada). */
export function SeasonPage() {
  const seasonId = Number(useParams().seasonId);
  const [season, setSeason] = useState<SeasonDTO | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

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

  if (season === undefined) return <Loading />;
  if (season === null) return <NotFound message="Temporada no encontrada." />;

  return (
    <Shell crumbs={[{ label: season.name }]}>
      <h2>{season.name}</h2>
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
    </Shell>
  );
}
