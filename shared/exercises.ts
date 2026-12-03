/**
 * Configuración por ejercicio. Cada ejercicio usa EXCLUSIVAMENTE su variable de velocidad:
 *  - Sentadilla profunda y press de banca: VMP (velocidad media propulsiva). Etiqueta T-Force «Vel. Media Fase Propulsiva (m/s)».
 *  - Remo tumbado: VMAX (velocidad máxima). Etiqueta T-Force «Vel. Máxima (m/s)».
 */
export type ExerciseKey = 'squat' | 'bench' | 'row';
export type VelocityVariable = 'VMP' | 'VMAX';
export type TestKey = 'pre' | 'post';

export interface ExerciseConfig {
  key: ExerciseKey;
  name: string;
  slug: string;
  velocityVariable: VelocityVariable;
  velocityName: string;
  /** V1RM por defecto (m/s). null = sin valor por defecto validado. */
  defaultV1rm: number | null;
  /** Fuente mostrada bajo el campo V1RM (curva polinómica) o el 1RM medido (regresión VMAX ~ %1RM del remo). */
  v1rmSource: string;
  /**
   * Cálculo de la curva (nunca se reutiliza entre ejercicios):
   *  - 'poly2':     sentadilla y press de banca · VMP. Curva polinómica V = a + b·Carga + c·Carga² (shared/curve.ts);
   *    1RM estimado con la V1RM.
   *  - 'row-fixed': remo tumbado · VMAX. Regresión individual VMAX ~ %1RM (2.º grado) con el 1RM medido
   *    (shared/intensityTable.ts). El identificador se conserva por compatibilidad; ya no hay ecuación fija.
   */
  model: 'poly2' | 'row-fixed';
}

export const EXERCISE_KEYS: ExerciseKey[] = ['squat', 'bench', 'row'];
export const TEST_KEYS: TestKey[] = ['pre', 'post'];

export const EXERCISES: Record<ExerciseKey, ExerciseConfig> = {
  squat: {
    key: 'squat',
    name: 'Sentadilla profunda',
    slug: 'sentadilla-profunda',
    velocityVariable: 'VMP',
    velocityName: 'velocidad media propulsiva (VMP)',
    defaultV1rm: 0.32,
    v1rmSource:
      'Valor por defecto 0,32 m/s: velocidad media en el 1RM de 0,32 ± 0,03 m/s (Sánchez-Medina et al., 2017).',
    model: 'poly2',
  },
  bench: {
    key: 'bench',
    name: 'Press de banca',
    slug: 'press-de-banca',
    velocityVariable: 'VMP',
    velocityName: 'velocidad media propulsiva (VMP)',
    defaultV1rm: 0.16,
    v1rmSource:
      'Valor por defecto 0,16 m/s: velocidad media en el 1RM de 0,16 ± 0,04 m/s (González-Badillo y Sánchez-Medina, 2010).',
    model: 'poly2',
  },
  row: {
    key: 'row',
    name: 'Remo tumbado',
    slug: 'remo-tumbado',
    velocityVariable: 'VMAX',
    velocityName: 'velocidad máxima (VMAX)',
    defaultV1rm: null,
    v1rmSource:
      'Remo tumbado: regresión individual polinómica de 2.º grado VMAX = a·%1RM² + b·%1RM + c con %1RM = 100 · carga / 1RM medido (mínimo 3 pares). Introduce el 1RM medido para calcularla.',
    model: 'row-fixed',
  },
};

export function isExerciseKey(v: unknown): v is ExerciseKey {
  return typeof v === 'string' && (EXERCISE_KEYS as string[]).includes(v);
}

export function isTestKey(v: unknown): v is TestKey {
  return typeof v === 'string' && (TEST_KEYS as string[]).includes(v);
}

export function exerciseFromSlug(slug: string | undefined): ExerciseConfig | undefined {
  return EXERCISE_KEYS.map((k) => EXERCISES[k]).find((e) => e.slug === slug);
}
