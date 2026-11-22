import type { ModelComparison as MC, ModelFit } from '../../../shared/modelSelection.ts';
import { fmt } from '../format.ts';

const NAME = { linear: 'Lineal', poly2: 'Polinómico de 2.º grado' } as const;

function signed(x: number, d: number) {
  return `${x < 0 ? '−' : '+'} ${fmt(Math.abs(x), d)}`;
}

export function modelEquation(m: ModelFit, vt: string): string {
  const [a, b, c] = m.coef;
  return m.model === 'linear'
    ? `${vt} = ${fmt(a, 4)} ${signed(b, 5)} · C`
    : `${vt} = ${fmt(a, 4)} ${signed(b, 5)} · C ${signed(c, 7)} · C²`;
}

/**
 * Comparación de modelos de la curva carga-velocidad (sentadilla y press de banca).
 * Muestra ambos ajustes con los mismos datos y el resultado del criterio de selección (shared/modelSelection.ts).
 */
export function ModelComparisonPanel({
  cmp,
  vt,
  showAlt,
  onToggleAlt,
}: {
  cmp: MC;
  vt: string;
  showAlt: boolean;
  onToggleAlt: (v: boolean) => void;
}) {
  if (!cmp.linear) return null;
  const rows: { m: ModelFit; evaluated: boolean }[] = [{ m: cmp.linear, evaluated: true }];
  if (cmp.poly) rows.push({ m: cmp.poly, evaluated: cmp.polyNotEvaluated == null });
  return (
    <div className="model-cmp">
      <div className="model-head">
        <span>
          Modelo seleccionado y utilizado en los cálculos: <b>{NAME[cmp.selected]}</b>
        </span>
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Modelo</th>
              <th>Ecuación (C = carga, kg)</th>
              <th>R²</th>
              <th>R² ajustado</th>
              <th>n</th>
              <th>Error típico (m/s)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ m, evaluated }) => (
              <tr key={m.model} className={m.model === cmp.selected ? 'row-selected' : evaluated ? undefined : 'row-muted'}>
                <td>{NAME[m.model]}</td>
                <td style={{ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 }}>{modelEquation(m, vt)}</td>
                <td className="num">{fmt(m.r2, 4)}</td>
                <td className="num">{fmt(m.r2adj, 4)}</td>
                <td className="num">{m.n}</td>
                <td className="num">{fmt(m.see, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="note model-reasons">
        {cmp.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {cmp.poly && cmp.polyNotEvaluated == null && (
        <label className="check" style={{ margin: '6px 0 0' }}>
          <input type="checkbox" checked={showAlt} onChange={(e) => onToggleAlt(e.target.checked)} />
          Mostrar también el modelo alternativo ({cmp.selected === 'poly2' ? 'lineal' : 'polinómico'}) en el gráfico (solo en el rango de cargas medido)
        </label>
      )}
      <div className="note">
        Criterio: se elige el modelo con mayor R² ajustado; si son iguales, el lineal. La curva, el 1RM estimado, la tabla de
        intensidades, el seguimiento y el estado del deportista se calculan con el modelo seleccionado.
      </div>
    </div>
  );
}
