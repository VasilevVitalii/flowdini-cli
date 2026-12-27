/**
 * Единственный файл, импортирующий `step` из движка (v5 §2.1). Остальной CLI
 * вызывает шаг через `fdStep`.
 */
import { step } from 'flowdini-engine';
import type { TStepParam, TResult } from '../ports/engine-contract.js';

/** Шаг движка: `fdStep(command, param)` → TResult (пустой результат). */
export const fdStep = step;

export type { TStepParam, TResult };
