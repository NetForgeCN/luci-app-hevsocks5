// Gentle, non-blocking PR hygiene checks (warn only, never fail CI).
const pr = danger.github.pr;
const touched = [
  ...(danger.git.modified_files || []),
  ...(danger.git.created_files || []),
  ...(danger.git.deleted_files || []),
];
const lines = (pr.additions || 0) + (pr.deletions || 0);

if (lines > 400) {
  warn(`本次 PR 改动 ${lines} 行，建议拆分以降低审查难度。`);
}
if (!pr.body || pr.body.trim().length < 10) {
  warn("PR 描述过短，建议说明改动原因与影响范围。");
}
if (touched.length >= 15) {
  warn(`本次 PR 涉及 ${touched.length} 个文件，建议按功能模块拆分。`);
}
