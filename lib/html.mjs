// Self-contained HTML report.
//
// The page is generated from the same review object the CLI prints, so it can
// never show a different conclusion than the tool. It deliberately avoids a
// single merged "timeline": a sorted list of ticks looks like a verdict while
// silently ignoring per-run clocks. Instead each question shows the joint gap,
// the retained correspondences, and the retrieval brief side by side.

import { VERDICT_TEXT } from './analysis.mjs';
import { hypothesisLines } from './review.mjs';
import { describePlan } from './plan.mjs';

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STATUS_LABEL = {
  proven: '可证明',
  partial: '部分可证',
  ambiguous: '对应关系冲突',
  unknown: '无法排序',
  contradictory: '材料矛盾',
};

const STATUS_CLASS = {
  proven: 'ok',
  partial: 'warn',
  ambiguous: 'bad',
  unknown: 'muted',
  contradictory: 'bad',
};

function gapText(gap) {
  if (!gap) return '无界（缺少锚）';
  return `[${gap.lo.toString()}, ${gap.hi.toString()}]`;
}

function verdictLabel(verdict) {
  return {
    before: 'A 早于 B',
    after: 'A 晚于 B',
    coincident: '同时',
    unknown: '无法排序',
    unordered: '无法排序',
    contradictory: '互相矛盾',
  }[verdict] ?? verdict;
}

function sectionQuestion(question) {
  if (question.error) {
    return `<section class="q bad"><h2>问题 ${question.index + 1}</h2>
      <p class="summary">引用无效：${escapeHtml(question.error)}</p></section>`;
  }
  const result = question.result;
  const statusClass = STATUS_CLASS[result.status] ?? 'muted';
  const hypotheses = hypothesisLines(result);
  const rows = hypotheses.map(line => `
      <tr class="${line.feasible ? '' : 'infeasible'}">
        <td>${line.feasible ? '可行' : '不可行'}</td>
        <td>${line.anchored ? '' : '无锚'}</td>
        <td>${escapeHtml(verdictLabel(line.verdict))}</td>
        <td class="mono">${line.gap ? escapeHtml(`[${line.gap.lo}, ${line.gap.hi}]`) : '无界'}</td>
        <td class="mono">${escapeHtml(line.links)}</td>
      </tr>`).join('');

  const notes = result.notes.map(note => `<li>${escapeHtml(note)}</li>`).join('');
  const independent = result.independent.length === 0 ? '' : `
      <h3>独立设备内已证先后</h3>
      <ul class="tight">${result.independent.slice(0, 8).map(proof =>
    `<li><span class="mono">${escapeHtml(proof.a)}</span> ${proof.verdict === 'before' ? '早于' : '晚于'} <span class="mono">${escapeHtml(proof.b)}</span></li>`).join('')}
      </ul>`;
  const contradictions = result.contradictions.length === 0 ? '' : `
      <h3>矛盾材料</h3>
      <ul class="tight">${result.contradictions.slice(0, 8).map(item =>
    `<li>${escapeHtml(item.reason)}：<span class="mono">${escapeHtml(item.links.map(link => `${link.event.id}→${link.pulse.id}`).join(', '))}</span></li>`).join('')}
      </ul>`;

  const marginal = result.marginalGap
    ? `各自最窄窗口之差 <span class="mono">${escapeHtml(gapText(result.marginalGap))}</span>`
    : '各自最窄窗口不足以给出差值';

  return `
  <section class="q">
    <h2>问题 ${question.index + 1}
      <span class="badge ${statusClass}">${STATUS_LABEL[result.status] ?? result.status}</span>
    </h2>
    <p class="pair mono">${escapeHtml(result.a.display)} &nbsp;对&nbsp; ${escapeHtml(result.b.display)}</p>
    <p class="summary">${escapeHtml(question.summary)}</p>
    <dl class="facts">
      <dt>联合差值 tA−tB</dt><dd class="mono strong">${escapeHtml(gapText(result.gap))}</dd>
      <dt>朴素对照</dt><dd>${marginal}</dd>
      <dt>${result.jointHelped ? '共同锚的作用' : '说明'}</dt>
      <dd>${result.jointHelped
    ? '只看各自最窄窗口会判为未知；两个 run 共用同一脉冲变量，联合约束把先后确定下来。'
    : '结论来自全部可行对应关系的联合判定。'}</dd>
      ${result.partialVerdict
    ? `<dt>条件结论</dt><dd>在 ${result.partialCount}/${result.feasibleCount} 组可锚定对应关系下 ${escapeHtml(VERDICT_TEXT[result.partialVerdict])}；整体仍不足以断言。</dd>`
    : ''}
    </dl>
    <h3>保留的标记对应关系与事件范围</h3>
    <table class="grid">
      <thead><tr><th>可行</th><th>锚</th><th>先后</th><th>差值范围</th><th>对应关系</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${independent}
    ${contradictions}
    <h3>取回建议</h3>
    <pre class="plan">${escapeHtml(describePlan(question.retrieval))}</pre>
  </section>`;
}

export function renderHtml(review, meta = {}) {
  const generated = new Date().toISOString();
  const questions = review.questions.map(sectionQuestion).join('\n');
  const catalogue = (review.catalogue ?? []).map(clip => `
      <tr>
        <td class="mono">${escapeHtml(clip.id)}</td>
        <td>${clip.cost}</td>
        <td class="mono">${escapeHtml(clip.source ?? '—')}</td>
        <td class="mono">${escapeHtml(clip.boots.join(', ') || '—')}</td>
        <td class="mono">${escapeHtml(clip.responses.map(r => `${r.node}:${r.boot}@${r.ticks}→${r.pulse}`).join('; ') || '—')}</td>
      </tr>`).join('');

  const extras = [
    meta.wireReport ? `<h2>字节流核对</h2><pre class="plan">${escapeHtml(meta.wireReport)}</pre>` : '',
    meta.comparison ? `<h2>与档案对照</h2><pre class="plan">${escapeHtml(meta.comparison)}</pre>` : '',
  ].join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>设备日志复验</title>
<style>
  :root {
    --bg: #0f1216;
    --panel: #171b21;
    --line: #2a313b;
    --text: #e6e9ee;
    --muted: #97a1ae;
    --ok: #3fa66a;
    --warn: #c9973a;
    --bad: #cf5b56;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9; --panel: #ffffff; --line: #dde2e8;
      --text: #1b2027; --muted: #5b6673;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 2rem clamp(1rem, 4vw, 3rem);
    background: var(--bg); color: var(--text);
    font: 15px/1.6 system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
  }
  h1 { font-size: 1.5rem; margin: 0 0 .25rem; }
  h2 { font-size: 1.15rem; margin: 0 0 .5rem; }
  h3 { font-size: .95rem; margin: 1.25rem 0 .5rem; color: var(--muted); text-transform: none; }
  .lede { color: var(--muted); margin: 0 0 1.5rem; max-width: 60ch; }
  .q {
    background: var(--panel); border: 1px solid var(--line);
    border-radius: 10px; padding: 1.25rem 1.4rem; margin: 0 0 1.25rem;
  }
  .q.bad { border-color: var(--bad); }
  .badge {
    font-size: .75rem; font-weight: 600; padding: .15rem .55rem;
    border-radius: 999px; margin-left: .5rem; vertical-align: middle;
    color: #fff;
  }
  .badge.ok { background: var(--ok); }
  .badge.warn { background: var(--warn); }
  .badge.bad { background: var(--bad); }
  .badge.muted { background: var(--muted); }
  .pair { color: var(--muted); margin: 0 0 .75rem; }
  .summary { font-size: 1.02rem; margin: 0 0 1rem; }
  .mono { font-family: var(--mono); font-size: .88em; }
  .strong { font-weight: 600; }
  dl.facts {
    display: grid; grid-template-columns: max-content 1fr;
    gap: .35rem 1rem; margin: 0 0 1rem;
  }
  dl.facts dt { color: var(--muted); }
  dl.facts dd { margin: 0; }
  table.grid { width: 100%; border-collapse: collapse; font-size: .9rem; }
  table.grid th, table.grid td {
    text-align: left; padding: .4rem .6rem; border-bottom: 1px solid var(--line);
    vertical-align: top;
  }
  table.grid th { color: var(--muted); font-weight: 600; }
  table.grid tr.infeasible { color: var(--muted); text-decoration: line-through; }
  ul.tight { margin: .25rem 0; padding-left: 1.2rem; }
  ul.tight li { margin: .15rem 0; font-size: .9rem; }
  pre.plan {
    background: var(--bg); border: 1px solid var(--line); border-radius: 8px;
    padding: .9rem 1rem; margin: 0; white-space: pre-wrap;
    font-family: var(--mono); font-size: .84rem; line-height: 1.55;
  }
  footer { color: var(--muted); font-size: .8rem; margin-top: 2rem; }
</style>
</head>
<body>
  <h1>设备日志复验</h1>
  <p class="lede">
    每个问题给出在全部可行时钟假设下的联合判定，并保留每种标记对应关系、事件时间范围与所需补测。
    网页不合并成单一时间线：本地计数排序本身不是结论。
  </p>
  ${questions}
  <section class="q">
    <h2>可取的同步记录片段</h2>
    <p class="lede">预算 ${review.budget === null ? '未限制' : review.budget}。片段只取回一侧时，仍按该侧能推出的结论计。</p>
    <table class="grid">
      <thead><tr><th>片段</th><th>代价</th><th>源脉冲</th><th>可及 run</th><th>已有响应</th></tr></thead>
      <tbody>${catalogue || '<tr><td colspan="5">未提供候选片段。</td></tr>'}</tbody>
    </table>
  </section>
  ${extras}
  <footer>资料目录：${escapeHtml(meta.folder ?? '')} · 生成于 ${escapeHtml(generated)}</footer>
</body>
</html>
`;
}
