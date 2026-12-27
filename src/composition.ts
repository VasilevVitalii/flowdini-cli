/**
 * Композиция (v5 §2.1): публичные сценарии и точки рантайма. Единственный
 * публичный фасад CLI (переиспользуется тестами и бинарником).
 */
export { cost } from './app/cost.js';
export { doctor } from './app/doctor.js';
export { run } from './app/run.js';
export { status } from './app/status.js';
export { runCli } from './cli/main.js';
export { bootstrap } from './runner/bootstrap.js';
export { makeExecutor } from './runner/executor.js';
export { buildParam } from './runner/param.js';
export { runStep } from './runner/step.js';
export type { TRunContext } from './runner/context.js';
