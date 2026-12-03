import { describe, expect, it } from 'vitest';
import { commonLoadComparison, effortIndex, velocityLossPercent } from '../shared/calc.ts';
import { curveAt, isDecreasingInRange, loadVelocityCurve, polyFit, polyLoadAtVelocity } from '../shared/curve.ts';
import { intensityTable } from '../shared/intensityTable.ts';

describe('comparación pre/post en cargas comunes', () => {
  it('solo cargas presentes en ambos tests, ordenadas, con cambio absoluto y relativo', () => {
    const pre = [
      { load: 60, velocity: 1.0 },
      { load: 40, velocity: 1.2 },
      { load: 80, velocity: 0.8 },
      { load: 100, velocity: 0.6 }, // solo en pre
    ];
    const post = [
      { load: 40, velocity: 1.26 },
      { load: 60, velocity: 0.95 },
      { load: 80, velocity: 0.8 },
      { load: 120, velocity: 0.5 }, // solo en post
      { load: null, velocity: 0.9 }, // no válido
    ];
    const rows = commonLoadComparison(pre, post);
    expect(rows.map((r) => r.load)).toEqual([40, 60, 80]);
    // 40 kg: 1,26 − 1,20 = +0,06 m/s; 0,06 / 1,20 · 100 = +5 %
    expect(rows[0].diff).toBeCloseTo(0.06, 10);
    expect(rows[0].percent).toBeCloseTo(5, 10);
    // 60 kg: 0,95 − 1,00 = −0,05 m/s → −5 %
    expect(rows[1].diff).toBeCloseTo(-0.05, 10);
    expect(rows[1].percent).toBeCloseTo(-5, 10);
    // 80 kg: sin cambio
    expect(rows[2].diff).toBe(0);
    expect(rows[2].percent).toBe(0);
  });

  it('carga repetida en un test: se usa la media de sus velocidades', () => {
    const rows = commonLoadComparison(
      [{ load: 50, velocity: 1.0 }, { load: 50, velocity: 1.1 }],
      [{ load: 50, velocity: 1.155 }],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].pre).toBeCloseTo(1.05, 10);
    expect(rows[0].percent).toBeCloseTo(10, 10);
  });

  it('sin cargas comunes → tabla vacía', () => {
    expect(commonLoadComparison([{ load: 40, velocity: 1 }], [{ load: 50, velocity: 1 }])).toEqual([]);
  });
});

describe('pérdida de velocidad e índice de esfuerzo (Rodríguez-Rosell et al., 2018)', () => {
  it('%VL = (V1 − Vlenta)/V1·100 e IE = V1 · %VL', () => {
    // V1 = 0,80; Vlenta = 0,60 → %VL = 25 %; IE = 0,80 · 25 = 20
    expect(velocityLossPercent(0.8, 0.6)).toBeCloseTo(25, 10);
    expect(effortIndex(0.8, 0.6)).toBeCloseTo(20, 10);
    // V1 = 1,00; Vlenta = 0,90 → 10 %; IE = 10
    expect(effortIndex(1.0, 0.9)).toBeCloseTo(10, 10);
    // Sin pérdida
    expect(effortIndex(0.7, 0.7)).toBe(0);
  });

  it('datos ausentes o incoherentes → sin resultado', () => {
    expect(velocityLossPercent(null, 0.5)).toBeNull();
    expect(velocityLossPercent(0.8, null)).toBeNull();
    expect(velocityLossPercent(0.8, 0.9)).toBeNull(); // la más lenta no puede ser más rápida
    expect(effortIndex(0, 0)).toBeNull();
  });
});

/* ===================== Curva carga-velocidad polinómica (sentadilla y press de banca) ===================== */

const pts = (rows: [number, number][]) => rows.map(([load, velocity]) => ({ load, velocity }));
// Parábola conocida: V = 1,6 − 0,004·C − 0,00006·C² (decreciente para C > 0).
const g = (x: number) => 1.6 - 0.004 * x - 0.00006 * x * x;
const EXACT = pts([20, 40, 60, 80, 100].map((x) => [x, g(x)]));

describe('curva polinómica · ajuste', () => {
  it('recupera exactamente un polinomio conocido (a, b, c, R² = 1)', () => {
    const f = polyFit(EXACT)!;
    expect(f.coef[0]).toBeCloseTo(1.6, 10);
    expect(f.coef[1]).toBeCloseTo(-0.004, 12);
    expect(f.coef[2]).toBeCloseTo(-0.00006, 14);
    expect(f.r2).toBeCloseTo(1, 12);
    expect(f.n).toBe(5);
    expect([f.minLoad, f.maxLoad]).toEqual([20, 100]);
    expect(isDecreasingInRange(f)).toBe(true);
  });

  it('coincide con un método independiente (ecuaciones normales por la regla de Cramer) con datos con ruido', () => {
    const P = pts([[20, 1.56], [40, 1.322], [60, 1.099], [80, 0.788], [90, 0.606], [95, 0.44], [100, 0.346]]);
    const S = [0, 1, 2, 3, 4].map((k) => P.reduce((s, p) => s + p.load ** k, 0));
    const T = [0, 1, 2].map((k) => P.reduce((s, p) => s + p.load ** k * p.velocity, 0));
    const M = [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]];
    const det = (m: number[][]) =>
      m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det(M);
    const sol = [0, 1, 2].map((j) => det(M.map((row, i) => row.map((v, k) => (k === j ? T[i] : v)))) / D);
    const f = polyFit(P)!;
    for (const x of [20, 55, 100]) expect(curveAt(f, x)).toBeCloseTo(sol[0] + sol[1] * x + sol[2] * x * x, 9);
  });

  it('ignora pares incompletos o no positivos', () => {
    const f = polyFit([...EXACT, { load: null, velocity: 1 }, { load: 50, velocity: 0 }, { load: -10, velocity: 1 }])!;
    expect(f.n).toBe(5);
    expect(f.coef[2]).toBeCloseTo(-0.00006, 14);
  });
});

describe('curva polinómica · 1RM, seguimiento y estado', () => {
  it('1RM = carga en la que la curva alcanza la V1RM (rama decreciente)', () => {
    const c = loadVelocityCurve(EXACT, 0.32);
    // Raíz exacta de 1,6 − 0,004x − 0,00006x² = 0,32 → x = (−0,004 + √(0,000016 + 0,0003072)) / 0,00012
    const x = (-0.004 + Math.sqrt(0.000016 + 4 * 0.00006 * 1.28)) / 0.00012;
    expect(c.oneRM!).toBeCloseTo(x, 8);
    expect(curveAt(c.fit!, c.oneRM!)).toBeCloseTo(0.32, 10);
    expect(loadVelocityCurve(EXACT, 0.16).oneRM!).toBeGreaterThan(c.oneRM!);
    expect(c.warnings).toEqual([]);
  });

  it('seguimiento con la curva; estado solo dentro del rango de cargas del Pre-test', () => {
    const c = loadVelocityCurve(EXACT, 0.32);
    expect(c.velocityAt(70)).toBeCloseTo(g(70), 12);
    expect(c.velocityAt(110)).toBeCloseTo(g(110), 12);
    expect(c.statusReference(70)).toEqual({ ok: true, velocity: expect.closeTo(g(70), 12) });
    expect(c.statusReference(110)).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango/) });
    expect(c.velocityAt(null)).toBeNull();
  });

  it('curva que no alcanza la V1RM en su rama decreciente → sin 1RM', () => {
    expect(polyLoadAtVelocity({ coef: [1.7, -0.024, 0.0002] }, 0.32)).toBeNull();
    const x = polyLoadAtVelocity({ coef: [1.7, -0.024, 0.0002] }, 1.2)!;
    expect(1.7 - 0.024 * x + 0.0002 * x * x).toBeCloseTo(1.2, 10);
  });
});

describe('curva polinómica · casos límite', () => {
  it('menos de 3 pares o menos de 3 cargas distintas → no calcula', () => {
    for (const P of [[], pts([[40, 1.2]]), pts([[40, 1.2], [60, 1.0]]), pts([[40, 1.2], [40, 1.21], [60, 1.0], [60, 1.01]])]) {
      const c = loadVelocityCurve(P, 0.32);
      expect(c.fit).toBeNull();
      expect(c.valid).toBe(false);
      expect(c.oneRM).toBeNull();
      expect(c.warnings).toContain('insufficient-points');
      expect(c.velocityAt(50)).toBeNull();
      expect(c.statusReference(50)).toMatchObject({ ok: false, reason: expect.stringMatching(/no hay Pre-test/) });
    }
  });

  it('3 cargas → calcula con aviso de estimación poco robusta', () => {
    const c = loadVelocityCurve(pts([[40, 1.2], [70, 0.95], [100, 0.6]]), 0.32);
    expect(c.fit).not.toBeNull();
    expect(c.warnings).toContain('few-points');
  });

  it('curva no decreciente → aviso, sin 1RM, sin tabla ni referencias', () => {
    const P = pts([[40, 0.5], [60, 0.6], [80, 0.7], [100, 0.8]]);
    const c = loadVelocityCurve(P, 0.32);
    expect(c.valid).toBe(false);
    expect(c.warnings).toContain('non-decreasing-poly');
    expect(c.oneRM).toBeNull();
    expect(intensityTable(P, c.oneRM).rows).toEqual([]);
    expect(c.velocityAt(60)).toBeNull();
    expect(c.statusReference(60).ok).toBe(false);
  });

  it('V1RM vacía o no positiva → sin 1RM, sin tabla y aviso', () => {
    for (const v of [null, undefined, Number.NaN, 0]) {
      const c = loadVelocityCurve(EXACT, v);
      expect(c.oneRM).toBeNull();
      expect(intensityTable(EXACT, c.oneRM).rows).toEqual([]);
      expect(c.warnings).toEqual(['missing-v1rm']);
    }
  });
});
