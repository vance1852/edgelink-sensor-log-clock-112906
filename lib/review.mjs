// Assemble the whole review: every question, its reasoning, and the retrieval
// brief. This is the single structure both the CLI and the HTML page render, so
// the page cannot show a different conclusion than the tool.

import { analyzeQuestion, explain, hypothesisLines } from './analysis.mjs';
import { resolveQuestions, selectEvent } from './records.mjs';
import { clipsFromRecords, planRetrieval } from './plan.mjs';

export { hypothesisLines };

/**
 * @param normalized  result of normalizeRecords
 * @param records     raw records object (for questions/opportunities/budget)
 * @param options     { includeLater, budget, clipCatalogue, log }
 */
export function reviewAll(normalized, records, options = {}) {
  const questions = resolveQuestions(records, normalized.evidence);
  const catalogue = options.clipCatalogue ?? clipsFromRecords(records);
  const budget = options.budget ?? records.budget ?? null;
  const analyses = [];

  for (const question of questions) {
    let a;
    let b;
    try {
      a = selectEvent(normalized.evidence, question.refs[0]);
      b = selectEvent(normalized.evidence, question.refs[1]);
    } catch (error) {
      analyses.push({
        index: question.index,
        id: question.id,
        error: error.message,
        refs: question.refs,
      });
      continue;
    }
    const result = analyzeQuestion(normalized, a, b);
    const retrieval = planRetrieval(normalized, a, b, {
      clipCatalogue: catalogue,
      budget,
      base: result,
    });
    analyses.push({
      index: question.index,
      id: question.id ?? `${a.key}|${b.key}`,
      a,
      b,
      result,
      retrieval,
      summary: explain(result),
    });
  }

  return {
    questions: analyses,
    catalogue: catalogue.map(clip => ({
      id: clip.id,
      cost: clip.cost,
      source: clip.source ?? null,
      boots: clip.boots ?? [],
      responses: (clip.responses ?? []).map(response => ({
        node: response.node,
        boot: response.boot,
        ticks: response.ticks,
        pulse: response.pulse,
        lag: response.lag ?? null,
      })),
    })),
    budget,
  };
}
