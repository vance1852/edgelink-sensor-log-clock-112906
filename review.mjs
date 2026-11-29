#!/usr/bin/env node
// Field review CLI.
//
//   node review.mjs [material-dir]                 whole review as text
//   node review.mjs [dir] --json                   machine-readable review
//   node review.mjs [dir] --html out.html          self-contained page
//   node review.mjs [dir] --with-later             include the `later` pool
//   node review.mjs [dir] --archive DIR            save this round's conclusions
//   node review.mjs [dir] --compare DIR            diff against an archived round
//   node review.mjs [dir] --wire                   also replay fixtures/wire.json
//
// Exit code is 0 for a rendered review (even when some questions are unknown),
// 2 when the material itself is invalid, so a pipeline can tell "no conclusion"
// apart from "bad input".

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readInput } from './input.mjs';
import { normalizeRecords, selectEvent } from './lib/records.mjs';
import { reviewAll, hypothesisLines } from './lib/review.mjs';
import { describePlan } from './lib/plan.mjs';
import { Archive, makeEntry, diffEntry, findPriorConclusions, archiveIndex } from './lib/archive.mjs';
import { renderHtml } from './lib/html.mjs';
import { readWire } from './lib/wire.mjs';

function parseArgs(argv) {
  const options = {
    folder: 'fixtures',
    json: false,
    html: null,
    withLater: false,
    archive: null,
    compare: null,
    index: null,
    wire: false,
  };
  const rest = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--html') options.html = argv[++index] ?? 'review.html';
    else if (arg === '--with-later') options.withLater = true;
    else if (arg === '--archive') options.archive = argv[++index];
    else if (arg === '--compare') options.compare = argv[++index];
    else if (arg === '--index') options.index = argv[++index];
    else if (arg === '--wire') options.wire = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else rest.push(arg);
  }
  if (rest.length > 0) options.folder = rest[0];
  return options;
}

function help() {
  return [
    '用法：node review.mjs [资料目录] [选项]',
    '',
    '  --json            输出机器可读结果',
    '  --html 文件       输出自包含网页',
    '  --with-later      把 later 池一并纳入分析',
    '  --archive 目录    保存本轮结论到档案',
    '  --compare 目录    与已存档案对照，指出改变的先后',
    '  --index 目录      列出档案材料索引（可按 run 过滤）',
    '  --wire            回放 fixtures/wire.json 并核对字节流',
  ].join('\n');
}

function fmtGap(gap) {
  if (!gap) return '无界';
  return `[${gap.lo.toString()}, ${gap.hi.toString()}]`;
}

function textReport(review, { wireReport = null, comparison = null } = {}) {
  const lines = [];
  lines.push('设备日志复验');
  lines.push('='.repeat(40));
  for (const question of review.questions) {
    if (question.error) {
      lines.push(`问题 ${question.index}：引用无效 — ${question.error}`);
      continue;
    }
    lines.push('');
    lines.push(`问题 ${question.index + 1}：${question.result.a.display} 对 ${question.result.b.display}`);
    lines.push('  ' + question.summary);
    lines.push(`  状态：${statusText(question.result.status)}；` +
      `联合差值 ${fmtGap(question.result.gap)}` +
      (question.result.marginalGap ? `；各自最窄窗口之差 ${fmtGap(question.result.marginalGap)}` : ''));
    if (question.result.jointHelped) {
      lines.push('  说明：只看各自最窄窗口会判为未知，共同锚约束把先后确定下来。');
    }
    for (const note of question.result.notes) lines.push('  · ' + note);
    if (question.result.partialVerdict) {
      lines.push(`  · 条件结论：在可锚定的对应关系下 ${verdictText(question.result.partialVerdict)}。`);
    }
    if (question.result.independent.length > 0) {
      lines.push('  · 独立设备内已证先后：' +
        question.result.independent.slice(0, 4)
          .map(proof => `${proof.a} ${proof.verdict === 'before' ? '早于' : '晚于'} ${proof.b}`)
          .join('；'));
    }
    if (question.result.contradictions.length > 0) {
      lines.push('  · 矛盾材料：');
      for (const contradiction of question.result.contradictions.slice(0, 4)) {
        lines.push('      - ' + contradiction.reason + '：' +
          contradiction.links.map(link => `${link.event.id}→${link.pulse.id}`).join(', '));
      }
    }
    lines.push('');
    lines.push('  取回建议：');
    lines.push(indent(describePlan(question.retrieval), '    '));
    if (question.result.hypotheses.length > 1) {
      lines.push('');
      lines.push('  保留的标记对应关系与事件范围：');
      for (const line of hypothesisLines(question.result)) {
        lines.push(`    ${line.feasible ? '可行' : '不可行'} ${line.anchored ? '' : '(无锚) '}` +
          `${verdictText(line.verdict)} ${line.gap ? fmtGap({ lo: { toString: () => line.gap.lo }, hi: { toString: () => line.gap.hi } }) : ''}` +
          `  ${line.links}`);
      }
    }
  }
  if (wireReport) {
    lines.push('');
    lines.push('字节流核对：');
    lines.push(indent(wireReport, '  '));
  }
  if (comparison) {
    lines.push('');
    lines.push('与档案对照：');
    lines.push(indent(comparison, '  '));
  }
  return lines.join('\n');
}

function indent(text, prefix) {
  return text.split('\n').map(line => prefix + line).join('\n');
}

function statusText(status) {
  return {
    proven: '可证明',
    partial: '部分可证',
    ambiguous: '对应关系冲突',
    unknown: '无法排序',
    contradictory: '材料矛盾',
    'same-run': '同一设备',
  }[status] ?? status;
}

function verdictText(verdict) {
  return {
    before: 'A 早于 B',
    after: 'A 晚于 B',
    coincident: '同时',
    unknown: '未知',
    unordered: '未知',
    contradictory: '矛盾',
  }[verdict] ?? verdict;
}

async function wireCheck() {
  try {
    const wire = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
    const chunks = wire.flat().map(chunk => Buffer.from(chunk, 'hex'));
    const { envelopes, pending } = readWire(chunks);
    return `拼接 ${chunks.length} 个分片，得到 ${envelopes.length} 条报文，尾部未完成 ${pending.length} 字符。`;
  } catch (error) {
    return '回放失败：' + error.message;
  }
}

async function compareWithArchive(archiveDir, review, normalized) {
  const archive = new Archive(archiveDir);
  const lines = [];
  for (const question of review.questions) {
    if (question.error) continue;
    const a = selectEvent(normalized.evidence, { node: question.a.node, boot: question.a.boot, kind: question.a.kind, ticks: question.a.ticks });
    const b = selectEvent(normalized.evidence, { node: question.b.node, boot: question.b.boot, kind: question.b.kind, ticks: question.b.ticks });
    const prior = await findPriorConclusions(archive, a.key, b.key);
    if (prior.length === 0) {
      lines.push(`${a.display} 对 ${b.display}：档案中没有旧结论。`);
      continue;
    }
    for (const { id, entry } of prior) {
      const diff = diffEntry(entry, question.result);
      if (!diff.changed) {
        lines.push(`${a.display} 对 ${b.display}：与档案 ${id} 一致。`);
      } else {
        lines.push(`${a.display} 对 ${b.display}：与档案 ${id} 不同 — ` +
          diff.changes.map(change => `${change.field} ${change.from} → ${change.to}`).join('；'));
      }
    }
  }
  return lines.join('\n');
}

async function saveRound(archiveDir, review, input, normalized) {
  const archive = new Archive(archiveDir);
  const saved = [];
  for (const question of review.questions) {
    if (question.error) continue;
    const id = `q${question.index + 1}-${Date.now().toString(36)}`;
    const entry = makeEntry({
      id,
      result: question.result,
      normalized,
      inputs: {
        'program.txt': input.programBytes,
        'records.json': input.recordsBytes,
      },
      aEvent: question.a,
      bEvent: question.b,
      createdAt: new Date().toISOString(),
      note: question.summary,
    });
    saved.push(await archive.save(entry));
  }
  return saved;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(help());
    return 0;
  }

  if (options.index) {
    const archive = new Archive(options.index);
    const entries = await archiveIndex(archive);
    if (entries.length === 0) {
      console.log(`档案 ${options.index} 中没有可索引的结论。`);
      return 0;
    }
    for (const entry of entries) {
      console.log(`${entry.id}  ${entry.question.a} 对 ${entry.question.b}  ` +
        `${verdictText(entry.verdict)} / ${statusText(entry.status)}` +
        (entry.gap ? `  差值 ${entry.gap}` : '') +
        `\n  材料：${entry.links.map(link => `${link.runKey}→${link.pulse}`).join('，')}`);
    }
    return 0;
  }

  let input;
  try {
    input = await readInput(options.folder);
  } catch (error) {
    console.error('读取资料失败：' + error.message);
    return 2;
  }

  let normalized;
  let review;
  try {
    normalized = normalizeRecords(input.records, {
      includeLater: options.withLater,
      recordsBytes: input.recordsBytes,
    });
    review = reviewAll(normalized, input.records, {
      includeLater: options.withLater,
    });
  } catch (error) {
    console.error('资料不合规：' + error.message);
    return 2;
  }

  const wireReport = options.wire ? await wireCheck() : null;
  const comparison = options.compare
    ? await compareWithArchive(options.compare, review, normalized)
    : null;

  if (options.archive) {
    const saved = await saveRound(options.archive, review, input, normalized);
    console.error(`已保存 ${saved.length} 条结论到 ${options.archive}`);
  }

  if (options.html) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(options.html, renderHtml(review, {
      folder: options.folder,
      source: input.source.toString('utf8'),
      wireReport,
      comparison,
    }));
    console.error(`已写出 ${options.html}`);
    if (!options.json) console.log(textReport(review, { wireReport, comparison }));
    return 0;
  }

  if (options.json) {
    console.log(JSON.stringify(serialise(review, normalized, { wireReport, comparison }), null, 2));
    return 0;
  }

  console.log(textReport(review, { wireReport, comparison }));
  return 0;
}

function serialise(review, normalized, extras = {}) {
  return {
    questions: review.questions.map(question => {
      if (question.error) return { index: question.index, error: question.error };
      return {
        index: question.index,
        id: question.id,
        summary: question.summary,
        a: question.result.a,
        b: question.result.b,
        status: question.result.status,
        verdict: question.result.verdict,
        partialVerdict: question.result.partialVerdict,
        partialCount: question.result.partialCount,
        gap: question.result.gap
          ? { lo: question.result.gap.lo.toString(), hi: question.result.gap.hi.toString() }
          : null,
        marginalGap: question.result.marginalGap
          ? { lo: question.result.marginalGap.lo.toString(), hi: question.result.marginalGap.hi.toString() }
          : null,
        jointHelped: question.result.jointHelped,
        notes: question.result.notes,
        feasible: question.result.feasibleCount,
        hypothesesTotal: question.result.totalHypotheses,
        hypotheses: hypothesisLines(question.result),
        independent: question.result.independent.map(proof => ({
          a: proof.a, b: proof.b, verdict: proof.verdict,
        })),
        contradictions: question.result.contradictions.map(item => ({
          reason: item.reason,
          links: item.links.map(link => `${link.event.id}→${link.pulse.id}`),
        })),
        retrieval: {
          baseline: question.retrieval.baseline.status,
          recommendation: question.retrieval.recommendation
            ? {
              plan: question.retrieval.recommendation.plan.map(entry => entry.id),
              result: {
                status: question.retrieval.recommendation.final.status,
                verdict: question.retrieval.recommendation.final.verdict,
              },
              conclusionChanged: question.retrieval.recommendation.conclusionChanged,
              remaining: question.retrieval.recommendation.remaining,
            }
            : null,
          candidates: question.retrieval.candidates.map(candidate => ({
            id: candidate.id,
            cost: candidate.cost,
            usable: candidate.status === 'usable',
            gainBoth: candidate.gain,
            achievable: candidate.achievable,
            both: candidate.both && { status: candidate.both.status, verdict: candidate.both.verdict },
            oneSided: (candidate.oneSided ?? []).map(entry => ({
              runKey: entry.link.event.runKey,
              status: entry.result.status,
              verdict: entry.result.verdict,
              flip: entry.flip,
            })),
          })),
        },
      };
    }),
    catalogue: review.catalogue,
    budget: review.budget,
    extras,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const code = await main();
  process.exitCode = code;
}
