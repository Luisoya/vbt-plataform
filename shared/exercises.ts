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
  /** Fuente mostrada bajo el campo V1RM (modelo lineal) o el 1RM medido (ecuación fija del remo). */
  v1rmSource: string;
  /**
   * Cálculo de la curva (documentado en shared/calc.ts; nunca se reutiliza entre ejercicios):
   *  - 'linear':    sentadilla y press de banca · VMP. Recta individual V = a + b·Carga; 1RM estimado con la V1RM.
   *  - 'row-fixed': remo tumbado · VMAX. Ecuación fija PV = f(%1RM) con el 1RM medido; sin regresión individual.
   */
  model: 'linear' | 'row-fixed';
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
    model: 'linear',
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
    model: 'linear',
  },
  row: {
    key: 'row',
    name: 'Remo tumbado',
    slug: 'remo-tumbado',
    velocityVariable: 'VMAX',
    velocityName: 'velocidad máxima (VMAX)',
    defaultV1rm: null,
    v1rmSource:
      'Ecuación fija del remo tumbado: VMAX = 0,00016693·%1RM² − 0,04524761·%1RM + 3,60940856, válida entre el 0 y el 100 % 1RM (Rodríguez-Rosell, Romero, Osuna y Jiménez, 2026, pendiente de publicación). Introduce el 1RM medido para pasar de %1RM a kg.',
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
