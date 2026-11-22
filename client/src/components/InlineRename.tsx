import { useState } from 'react';

/**
 * Título editable en el sitio (temporadas y ciclos): «Renombrar» → campo + Guardar / Cancelar.
 * Solo cambia el nombre del registro existente; nunca crea uno nuevo.
 * Enter guarda, Escape cancela. Si el guardado falla, se mantiene la edición (el error se muestra en la cabecera).
 */
export function InlineRename({
  value,
  onSave,
  label,
  style,
}: {
  value: string;
  onSave: (name: string) => Promise<void>;
  /** Texto accesible del campo, p. ej. «Nombre de la temporada». */
  label: string;
  style?: React.CSSProperties;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);

  const clean = draft.trim().replace(/\s+/g, ' ');
  const canSave = clean.length > 0 && clean.length <= 80 && clean !== value && !busy;

  async function save() {
    if (!canSave) return;
    setBusy(true);
    try {
      await onSave(clean);
      setEditing(false);
    } catch {
      /* el error ya se muestra en la cabecera; se mantiene la edición */
    } finally {
      setBusy(false);
    }
  }

  function cancel() {
    setDraft(value);
    setEditing(false);
  }

  if (!editing)
    return (
      <div className="rename" style={style}>
        <h2 style={{ margin: 0 }}>{value}</h2>
        <button
          className="btn ghost small"
          onClick={() => {
            setDraft(value);
            setEditing(true);
          }}
        >
          Renombrar
        </button>
      </div>
    );

  return (
    <form
      className="rename"
      style={style}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        type="text"
        autoFocus
        aria-label={label}
        value={draft}
        maxLength={80}
        className={clean.length === 0 ? 'invalid' : ''}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') cancel();
        }}
      />
      <button className="btn" type="submit" disabled={!canSave}>
        Guardar
      </button>
      <button className="btn ghost" type="button" onClick={cancel} disabled={busy}>
        Cancelar
      </button>
    </form>
  );
}
