import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type SeasonDTO } from '../api.ts';
import { Loading, Shell } from '../App.tsx';

/** Inicio: temporadas. Las temporadas no se mezclan; las anteriores siguen consultables. */
export function HomePage() {
  const [seasons, setSeasons] = useState<SeasonDTO[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.seasons().then(setSeasons).catch(() => setSeasons([]));
  }, []);

  async function createSeason() {
    if (busy || !seasons) return;
    const next = seasons.length ? Math.max(...seasons.map((s) => s.year)) + 1 : new Date().getFullYear();
    const txt = window.prompt('Año de la nueva temporada:', String(next));
    if (txt == null) return;
    const year = Number(txt.trim());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return window.alert('Introduce un año válido (p. ej., 2027).');
    if (seasons.some((s) => s.year === year)) return window.alert(`La Temporada ${year} ya existe.`);
    setBusy(true);
    try {
      await api.createSeason(year);
      setSeasons(await api.seasons());
    } finally {
      setBusy(false);
    }
  }

  if (!seasons) return <Loading />;

  return (
    <Shell crumbs={[]}>
      <h2>Temporadas</h2>
      <p className="sub">Selecciona una temporada para acceder a sus ciclos de entrenamiento.</p>
      <div className="grid">
        {[...seasons].reverse().map((s) => {
          const n = s.cycle_count ?? 0;
          return (
            <Link key={s.id} className="tile" to={`/temporada/${s.id}`}>
              <div>
                <h3>{s.name}</h3>
                <div className="meta">
                  {n} ciclo{n === 1 ? '' : 's'} de entrenamiento
                </div>
              </div>
              <div>
                <span className="badge">Abrir</span>
              </div>
            </Link>
          );
        })}
        <button className="tile new" onClick={createSeason} disabled={busy}>
          <div>
            <div className="plus">+</div>
            Crear nueva temporada
          </div>
        </button>
      </div>
    </Shell>
  );
}
