import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, type AthleteDTO, type CycleDTO, type PersonDTO, type Source, type StatusEntryDTO } from '../api.ts';
import { Loading, NotFound, Shell, cycleCrumbs, type Crumb } from '../App.tsx';
import { exerciseFromSlug, exerciseTag, type ExerciseConfig, type TestKey } from '../../../shared/exercises.ts';
import { numToInput } from '../format.ts';
import { TestTab } from '../components/TestTab.tsx';
import { TrackingTab } from '../components/TrackingTab.tsx';
import { StatusTab } from '../components/StatusTab.tsx';
import { ImportDialog } from '../components/ImportDialog.tsx';
import { clearSessionDetailCache } from '../components/SessionDetail.tsx';
import { CMJ_TABS, CmjAthleteView } from '../components/CmjAthleteView.tsx';

/* ---------- Estado editable de un deportista (texto tal como se escribe) ---------- */
export interface PointRow { id: number; load: string; vel: string }
export interface TestState { points: PointRow[]; v1rm: string; oneRm: string; source: Source; sourceDetail: Record<string, unknown> | null }
/** Seguimiento: v1 = rep. más rápida de la serie principal; v2 = última rep. (orden real). */
export interface SessionRow { id: number; label: string; load: string; v1: string; v2: string; source: Source }
export interface AthleteState {
  id: number;
  name: string;
  tests: Record<TestKey, TestState>;
  sessions: SessionRow[];
  status: StatusEntryDTO[];
}

function toState(d: AthleteDTO): AthleteState {
  const t = (k: TestKey): TestState => ({
    points: d.tests[k].points.map((p) => ({ id: p.id, load: numToInput(p.load_kg), vel: numToInput(p.velocity_ms) })),
    v1rm: numToInput(d.tests[k].v1rm_ms),
    oneRm: numToInput(d.tests[k].one_rm_kg),
    source: d.tests[k].source,
    sourceDetail: d.tests[k].source_detail,
  });
  return {
    id: d.id,
    name: d.name,
    tests: { pre: t('pre'), post: t('post') },
    sessions: d.sessions.map((s) => ({
      id: s.id,
      label: s.label_or_date,
      load: numToInput(s.load_kg),
      v1: numToInput(s.v1_ms),
      v2: numToInput(s.v2_ms),
      source: s.source,
    })),
    status: d.status,
  };
}

export const TABS = [
  { slug: 'pre-test', label: 'Pre-test' },
  { slug: 'seguimiento', label: 'Seguimiento del entrenamiento' },
  { slug: 'estado', label: 'Estado del deportista' },
  { slug: 'post-test', label: 'Post-test' },
] as const;

export function ExercisePage() {
  const params = useParams();
  const navigate = useNavigate();
  const cycleId = Number(params.cycleId);
  const ex = exerciseFromSlug(params.exercise);
  const athleteId = params.athleteId ? Number(params.athleteId) : null;
  // Pestañas según el tipo de ejercicio: VBT (tests, seguimiento, estado) o CMJ (registro habitual, historial, fatiga).
  const tabs: readonly { slug: string; label: string }[] = ex?.kind === 'jump' ? CMJ_TABS : TABS;
  const firstTab = tabs[0].slug;
  const tab = tabs.find((t) => t.slug === params.tab);

  const [cycle, setCycle] = useState<CycleDTO | null | undefined>(undefined);
  const [athletes, setAthletes] = useState<{ id: number; name: string }[] | undefined>(undefined);
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [persons, setPersons] = useState<PersonDTO[]>([]);
  const [reloadKey, setReloadKey] = useState(0);

  const loadList = useCallback(async () => {
    if (!ex) return;
    setAthletes(await api.athletes(cycleId, ex.key));
    api.persons().then(setPersons).catch(() => setPersons([]));
  }, [cycleId, ex]);

  useEffect(() => {
    setCycle(undefined);
    setAthletes(undefined);
    if (!ex || !Number.isInteger(cycleId) || cycleId <= 0) return setCycle(null);
    api
      .cycle(cycleId)
      .then(async (c) => {
        setCycle(c);
        await loadList();
      })
      .catch(() => setCycle(null));
  }, [cycleId, ex, loadList]);

  if (!ex || cycle === null) return <NotFound message="Ciclo o ejercicio no encontrado." />;
  if (cycle === undefined || athletes === undefined) return <Loading />;

  const base = `/ciclo/${cycle.id}/${ex.slug}`;
  const current = athletes.find((a) => a.id === athleteId);

  // Sin deportista seleccionado: se abre el primero.
  if (athleteId == null && athletes.length > 0) return <Navigate replace to={`${base}/${athletes[0].id}/${firstTab}`} />;
  if (athleteId != null && !current) return <NotFound message="Deportista no encontrado en este ciclo y ejercicio." />;
  if (current && !tab) return <Navigate replace to={`${base}/${current.id}/${firstTab}`} />;

  async function addAthlete() {
    const name = newName.trim();
    if (!name || adding || !ex || !cycle) return;
    setAdding(true);
    try {
      let a: AthleteDTO | null = null;
      try {
        a = await api.createAthlete(cycle.id, ex.key, { name });
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
        const candidates = (e.body.candidates as PersonDTO[] | undefined) ?? [];
        if (!candidates.length) return window.alert(e.message);
        // Nunca se fusiona sin confirmación: se pregunta si es la misma persona.
        for (const c of candidates) {
          if (window.confirm(`Ya existe una persona llamada «${c.name}».\n\n¿Es la misma persona? (Aceptar = sí, usar su identidad para enlazar su historial)`)) {
            a = await api.createAthlete(cycle.id, ex.key, { person_id: c.id });
            break;
          }
        }
        if (!a) {
          if (!window.confirm(`¿Crear una persona NUEVA llamada «${name}», distinta de la ya registrada?`)) return;
          a = await api.createAthlete(cycle.id, ex.key, { name, new_person: true });
        }
      }
      setNewName('');
      await loadList();
      navigate(`${base}/${a.id}/${firstTab}`);
    } catch (e) {
      window.alert(`No se pudo añadir el deportista: ${(e as Error).message}`);
    } finally {
      setAdding(false);
    }
  }

  async function deleteAthlete(id: number, name: string) {
    if (!window.confirm(`¿Eliminar a «${name}» y todos sus datos (${ex!.kind === 'jump' ? 'registros CMJ habituales y pruebas de fatiga' : 'pre-test, post-test y seguimiento'}) de ${ex!.name}? Esta acción no se puede deshacer.`)) return;
    await api.deleteAthlete(id);
    await loadList();
    navigate(base, { replace: true });
  }

  const crumbs: Crumb[] = [...cycleCrumbs(cycle, true), { label: ex.name, to: base }];
  if (current && tab) crumbs.push({ label: current.name, to: `${base}/${current.id}/${firstTab}` }, { label: tab.label });

  return (
    <Shell crumbs={crumbs}>
      <h2>
        {ex.name}{' '}
        <span className="badge" style={{ verticalAlign: 'middle' }}>{exerciseTag(ex)}</span>
      </h2>
      <p className="sub">
        {ex.kind === 'vbt' ? (
          <>
            {cycle.name} · Velocidad utilizada en este ejercicio: <b>{ex.velocityName}</b>
          </>
        ) : (
          <>
            {cycle.name} · Variable registrada: <b>{ex.measureName}</b>
          </>
        )}
      </p>

      <div className="tabs" role="tablist" aria-label="Deportistas">
        {athletes.map((a) => (
          <Link
            key={a.id}
            role="tab"
            aria-selected={a.id === athleteId}
            className={`tab ${a.id === athleteId ? 'active' : ''}`}
            to={`${base}/${a.id}/${tab?.slug ?? firstTab}`}
          >
            {a.name}
          </Link>
        ))}
        <form
          className="addath"
          onSubmit={(e) => {
            e.preventDefault();
            void addAthlete();
          }}
        >
          <input
            type="text"
            list="persons-list"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Nombre del deportista"
            aria-label="Nombre del deportista"
          />
          <datalist id="persons-list">
            {persons.filter((p) => !athletes.some((a) => a.name === p.name)).map((p) => (
              <option key={p.id} value={p.name} />
            ))}
          </datalist>
          <button className="btn ghost" type="submit" disabled={!newName.trim() || adding}>
            + Añadir deportista
          </button>
        </form>
      </div>

      {current && tab && ex.kind === 'jump' ? (
        <CmjAthleteView
          key={current.id}
          athleteId={current.id}
          tabSlug={tab.slug as (typeof CMJ_TABS)[number]['slug']}
          base={`${base}/${current.id}`}
          onDelete={() => deleteAthlete(current.id, current.name)}
        />
      ) : current && tab && ex.kind === 'vbt' ? (
        <AthleteView
          key={`${current.id}-${reloadKey}`}
          cycleId={cycle.id}
          ex={ex}
          athleteId={current.id}
          tabSlug={tab.slug as (typeof TABS)[number]['slug']}
          base={`${base}/${current.id}`}
          onDelete={() => deleteAthlete(current.id, current.name)}
          onImported={() => {
            clearSessionDetailCache();
            void loadList();
            setReloadKey((k) => k + 1);
          }}
        />
      ) : (
        <div className="card empty">Todavía no hay deportistas en este ejercicio. Añade el primero con el control superior.</div>
      )}
    </Shell>
  );
}

function AthleteView(props: {
  cycleId: number;
  ex: ExerciseConfig;
  athleteId: number;
  tabSlug: (typeof TABS)[number]['slug'];
  base: string;
  onDelete: () => void;
  onImported: () => void;
}) {
  const { cycleId, ex, athleteId, tabSlug, base, onDelete, onImported } = props;
  const [state, setState] = useState<AthleteState | null | undefined>(undefined);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    api
      .athlete(cycleId, ex.key, athleteId)
      .then((d) => setState(toState(d)))
      .catch(() => setState(null));
  }, [cycleId, ex.key, athleteId]);

  if (state === undefined) return <div className="card empty">Cargando…</div>;
  if (state === null) return <div className="card empty">No se pudieron cargar los datos del deportista.</div>;

  const setS = setState as Dispatch<SetStateAction<AthleteState>>;
  const setTest = (k: TestKey) => (fn: (t: TestState) => TestState) =>
    setS((s) => ({ ...s, tests: { ...s.tests, [k]: fn(s.tests[k]) } }));
  const setSessions = (fn: (rows: SessionRow[]) => SessionRow[]) => setS((s) => ({ ...s, sessions: fn(s.sessions) }));

  return (
    <>
      <div className="subtabs-row">
        <div className="subtabs" role="tablist" aria-label="Pestañas del deportista">
          {TABS.map((t) => (
            <Link key={t.slug} role="tab" aria-selected={t.slug === tabSlug} className={`subtab ${t.slug === tabSlug ? 'active' : ''}`} to={`${base}/${t.slug}`}>
              {t.label}
            </Link>
          ))}
        </div>
        <button className="btn red" onClick={() => setImporting(true)} style={{ marginLeft: 'auto' }}>
          IMPORTAR SESIÓN T-FORCE
        </button>
        <button className="btn danger" onClick={onDelete} style={{ marginLeft: 0 }}>Eliminar deportista</button>
      </div>
      {importing && (
        <ImportDialog
          athleteId={athleteId}
          personName={state.name}
          onClose={(imported) => {
            setImporting(false);
            if (imported) onImported();
          }}
        />
      )}
      {tabSlug === 'pre-test' && <TestTab key="pre" ex={ex} athleteId={athleteId} test="pre" state={state.tests.pre} update={setTest('pre')} />}
      {tabSlug === 'post-test' && <TestTab key="post" ex={ex} athleteId={athleteId} test="post" state={state.tests.post} update={setTest('post')} compareWith={state.tests.pre} />}
      {tabSlug === 'seguimiento' && (
        <TrackingTab ex={ex} athleteId={athleteId} pre={state.tests.pre} sessions={state.sessions} update={setSessions} />
      )}
      {tabSlug === 'estado' && <StatusTab ex={ex} pre={state.tests.pre} entries={state.status} />}
    </>
  );
}
