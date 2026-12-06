import { useState } from 'react';
import { api, type ImportDecisions, type ImportPreview, type ImportSessionView, type ImportSummary, type SessionKind } from '../api.ts';
import { fmt, parseNum } from '../format.ts';
// Solo ejercicios VBT: la importación T-Force no existe para el CMJ.
import { EXERCISES, VBT_EXERCISE_KEYS as EXERCISE_KEYS, type VbtExerciseKey as ExerciseKey } from '../../../shared/exercises.ts';

const KIND_LABEL: Record<SessionKind, string> = { pre: 'Pre-test', post: 'Post-test', training: 'Entrenamiento (seguimiento y estado)' };
const CLASS_LABEL = { test: 'Test', training: 'Entrenamiento', unknown: 'Sin clasificar' } as const;

interface Choice {
  include: boolean;
  kind: SessionKind | null;
  mainSeries: string[];
  oneRm: string;
}

function defaultChoice(s: ImportSessionView): Choice {
  return {
    // Las sesiones que requieren confirmación empiezan sin marcar: marcarlas es la confirmación.
    include: !s.blocked && !!s.suggestedKind && s.confirmations.length === 0,
    kind: s.suggestedKind,
    mainSeries: s.training?.proposal?.series ?? [],
    oneRm: s.oneRmSuggestion != null ? String(s.oneRmSuggestion).replace('.', ',') : '',
  };
}

/** Importar sesión T-Force: seleccionar ZIP → vista previa → confirmar. Único punto de entrada de importación. */
export function ImportDialog({ athleteId, personName, onClose }: { athleteId: number; personName: string; onClose: (imported: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [aliases, setAliases] = useState<Record<string, ExerciseKey>>({});
  const [personConfirmed, setPersonConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);

  function applyPreview(p: ImportPreview) {
    setPreview(p);
    setChoices((prev) => Object.fromEntries(p.sessions.map((s) => [s.key, prev[s.key] && !s.blocked ? prev[s.key] : defaultChoice(s)])));
  }

  async function upload() {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      applyPreview(await api.importPreview(athleteId, file));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function setAlias(raw: string, ex: ExerciseKey | '') {
    if (!preview) return;
    const next = { ...aliases };
    if (ex) next[raw] = ex;
    else delete next[raw];
    setAliases(next);
    setBusy(true);
    try {
      applyPreview(await api.importRefresh(athleteId, preview.token, { exerciseAliases: next }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const update = (key: string, patch: Partial<Choice>) => setChoices((c) => ({ ...c, [key]: { ...c[key], ...patch } }));

  const selected = preview ? preview.sessions.filter((s) => choices[s.key]?.include && !s.blocked) : [];
  const problems: string[] = [];
  if (preview) {
    if (!preview.personCheck.ok && !(preview.personCheck.needsConfirm && personConfirmed)) problems.push(preview.personCheck.message ?? 'Identidad no confirmada.');
    for (const s of selected) {
      const c = choices[s.key];
      if (!c.kind) problems.push(`${s.date}: elige el tipo de sesión.`);
      if (c.kind === 'training' && s.training?.ambiguous && c.mainSeries.length !== 3) problems.push(`${s.date}: marca las tres series principales.`);
      if (c.kind !== 'training' && s.exercise === 'row' && c.oneRm.trim() !== '' && !(parseNum(c.oneRm)! > 0)) problems.push(`${s.date}: 1RM no válido.`);
    }
  }

  async function confirm() {
    if (!preview || problems.length || selected.length === 0) return;
    const decisions: ImportDecisions = {
      personConfirmed,
      exerciseAliases: aliases,
      sessions: Object.fromEntries(
        selected.map((s) => {
          const c = choices[s.key];
          return [
            s.key,
            {
              action: 'import' as const,
              kind: c.kind!,
              mainSeries: c.kind === 'training' && s.training?.ambiguous ? c.mainSeries : undefined,
              oneRm: s.exercise === 'row' && c.kind !== 'training' ? parseNum(c.oneRm) : undefined,
            },
          ];
        }),
      ),
    };
    setBusy(true);
    setError(null);
    try {
      setSummary(await api.importConfirm(athleteId, preview.token, decisions));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Importar sesión T-Force">
      <div className="dialog">
        <h3>Importar sesión T-Force · {personName}</h3>
        <p className="sub" style={{ marginBottom: 12 }}>
          Selecciona el ZIP exportado de T-Force. Se mostrará una vista previa y no se guardará nada hasta que confirmes.
        </p>
        {error && <div className="error">{error}</div>}

        {summary ? (
          <>
            <div className="ok">
              Importación completada: {summary.imported.length} sesión(es) guardada(s)
              {summary.skipped.length ? `, ${summary.skipped.length} omitida(s)` : ''}.
            </div>
            <ul style={{ fontSize: 13 }}>
              {summary.imported.map((i) => (
                <li key={i.key}>
                  {i.date} · {EXERCISES[i.exercise].name} · {KIND_LABEL[i.kind]}: {i.detail}
                </li>
              ))}
              {summary.skipped.map((i) => (
                <li key={i.key} style={{ color: 'var(--muted)' }}>
                  {i.date}: no importada ({i.reason})
                </li>
              ))}
            </ul>
            <div className="actions">
              <button className="btn" onClick={() => onClose(summary.imported.length > 0)}>Cerrar</button>
            </div>
          </>
        ) : !preview ? (
          <>
            <input type="file" accept=".zip,application/zip" aria-label="Archivo ZIP de T-Force" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <div className="actions">
              <button className="btn ghost" onClick={() => onClose(false)}>Cancelar</button>
              <button className="btn" disabled={!file || busy} onClick={upload}>{busy ? 'Leyendo…' : 'Ver vista previa'}</button>
            </div>
          </>
        ) : (
          <>
            <div className="note" style={{ marginTop: 0 }}>
              {preview.totals.sessions} sesión(es) y {preview.totals.series} serie(s) en el ZIP · Archivos de: {preview.fileAthletes.join(', ') || '—'}.
              Solo se lee la hoja SUBIDAS. Cada archivo es una serie independiente.
            </div>
            {preview.personCheck.message &&
              (preview.personCheck.needsConfirm ? (
                <label className="check warn">
                  <input type="checkbox" checked={personConfirmed} onChange={(e) => setPersonConfirmed(e.target.checked)} />
                  <span>{preview.personCheck.message}</span>
                </label>
              ) : (
                <div className="error">{preview.personCheck.message}</div>
              ))}
            {preview.unknownExercises.map((raw) => (
              <div className="warn" key={raw}>
                Ejercicio desconocido en T-Force: «{raw}». ¿A qué ejercicio corresponde? (se recordará){' '}
                <select value={aliases[raw] ?? ''} onChange={(e) => void setAlias(raw, e.target.value as ExerciseKey | '')} aria-label={`Ejercicio para ${raw}`}>
                  <option value="">Elegir…</option>
                  {EXERCISE_KEYS.map((k) => (
                    <option key={k} value={k}>{EXERCISES[k].name}</option>
                  ))}
                </select>
              </div>
            ))}
            {preview.issues.length > 0 && (
              <div className="warn">
                <b>Archivos con problemas (no se importan):</b>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                  {preview.issues.map((i) => (
                    <li key={i.path}>
                      {i.path}: {i.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {preview.ignored.length > 0 && <div className="note">Ignorados (no son .xls/.xlsx): {preview.ignored.join(', ')}</div>}

            {preview.sessions.map((s) => (
              <SessionCard key={s.key} s={s} c={choices[s.key]} update={(p) => update(s.key, p)} />
            ))}

            {problems.length > 0 && selected.length > 0 && (
              <div className="warn" style={{ marginTop: 12 }}>
                {problems.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </div>
            )}
            <div className="actions">
              <button className="btn ghost" onClick={() => onClose(false)}>Cancelar</button>
              <button className="btn" disabled={busy || problems.length > 0 || selected.length === 0} onClick={confirm}>
                {busy ? 'Guardando…' : `Confirmar e importar ${selected.length} sesión(es)`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function SessionCard({ s, c, update }: { s: ImportSessionView; c: Choice | undefined; update: (p: Partial<Choice>) => void }) {
  if (!c) return null;
  const [y, m, d] = s.date.split('-');
  const vt = s.velocityType ?? '';
  const candidateSeries = new Set((s.training?.candidates ?? []).flatMap((x) => x.series));
  return (
    <div className={`import-session ${s.blocked ? 'blocked' : ''}`}>
      <div className="head">
        <b>
          {d}/{m}/{y}
        </b>
        <span>{s.exercise ? EXERCISES[s.exercise].name : s.exerciseRaw}</span>
        {vt && <span className="badge">{vt}</span>}
        {s.classification && <span className="src-tag">Detectado: {CLASS_LABEL[s.classification]}</span>}
        {s.alreadyImported && <span className="src-tag">Ya importada</span>}
        {s.willCreateAthlete && !s.blocked && <span className="src-tag">Se añadirá a {s.exercise ? EXERCISES[s.exercise].name : ''} en este ciclo</span>}
      </div>
      {s.blocked ? (
        <div className="note" style={{ marginTop: 0 }}>{s.blocked}</div>
      ) : (
        <>
          {s.reasons.map((r) => (
            <div className="note" style={{ marginTop: 0 }} key={r}>{r}</div>
          ))}
          {s.confirmations.map((r) => (
            <div className="warn" style={{ margin: '6px 0' }} key={r}>{r}</div>
          ))}
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' }}>
            <label className="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={c.include} onChange={(e) => update({ include: e.target.checked })} />
              <span>{s.confirmations.length ? 'He revisado y confirmo: importar esta sesión' : 'Importar esta sesión'}</span>
            </label>
            <select value={c.kind ?? ''} onChange={(e) => update({ kind: (e.target.value || null) as SessionKind | null })} aria-label="Tipo de sesión">
              <option value="">Tipo…</option>
              {s.allowedKinds.map((k) => (
                <option key={k} value={k}>{KIND_LABEL[k]}</option>
              ))}
            </select>
            {s.exercise === 'row' && c.kind && c.kind !== 'training' && (
              <label className="v1rm" style={{ margin: 0 }}>
                1RM medido:
                <span className="unit">
                  <input type="text" inputMode="decimal" value={c.oneRm} onChange={(e) => update({ oneRm: e.target.value })} />
                  kg
                </span>
              </label>
            )}
          </div>
          {c.kind === 'training' && s.training && (
            <div className="note" style={{ marginTop: 0 }}>
              {s.training.proposal && !s.training.ambiguous
                ? `Serie principal: ${s.training.proposal.load} kg (3 series). Se guarda V1 = ${fmt(s.training.v1, 3)} y V2 = ${fmt(s.training.v2, 3)} m/s de la primera (${s.training.firstSeries?.slice(11)}).`
                : s.training.ambiguous
                  ? 'Marca en la tabla las tres series principales (columna «Principal»).'
                  : s.training.message}
            </div>
          )}
          {c.kind && c.kind !== 'training' && s.test && (
            <div className="note" style={{ marginTop: 0 }}>
              Curva: una velocidad por carga (la mejor repetición): {s.test.curve.map((p) => `${fmt(p.load, 1)} kg → ${fmt(p.velocity, 3)}`).join(' · ')}.
              {s.test.excluded.length > 0 && ` Excluidas de la curva: ${s.test.excluded.map((x) => x.slice(11)).join(', ')}.`}
            </div>
          )}
        </>
      )}
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Hora</th>
              <th>Carga (kg)</th>
              <th>Rep.</th>
              <th>Mejor {vt}</th>
              <th>1.ª rep.</th>
              <th>Última rep.</th>
              <th>Papel</th>
              <th>Estado</th>
              {c.kind === 'training' && s.training?.ambiguous && <th>Principal</th>}
            </tr>
          </thead>
          <tbody>
            {s.series.map((r) => (
              <tr key={r.datetime + r.fileName} className={r.role.startsWith('excluida') || r.status !== 'new' ? 'row-muted' : ''}>
                <td className="num">{r.time}</td>
                <td className="num">{fmt(r.load, 2)}</td>
                <td className="num">{r.repCount ?? '—'}</td>
                <td className="num">{fmt(r.best, 3)}</td>
                <td className="num">{fmt(r.first, 3)}</td>
                <td className="num">{fmt(r.last, 3)}</td>
                <td>{r.role}</td>
                <td>{r.status === 'new' ? 'nueva' : r.status === 'already' ? 'ya importada' : `error: ${r.note}`}</td>
                {c.kind === 'training' && s.training?.ambiguous && (
                  <td>
                    {candidateSeries.has(r.datetime) && (
                      <input
                        type="checkbox"
                        aria-label={`Serie principal ${r.time}`}
                        checked={c.mainSeries.includes(r.datetime)}
                        onChange={(e) =>
                          update({ mainSeries: e.target.checked ? [...c.mainSeries, r.datetime].sort() : c.mainSeries.filter((x) => x !== r.datetime) })
                        }
                      />
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
