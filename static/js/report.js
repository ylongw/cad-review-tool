import { $, apiJson, encodeRelPath } from "./api.js";
import { element, icon } from "./icons.js";

function verdict(report) {
  if (report.matches_export === false) return ["版本不符", "warn"];
  if (!report.ok || report.meshes.some((m) => m.watertight === false)) return ["门禁失败", "danger"];
  if (report.checks.some((c) => c.incomplete)) return ["检查异常", "warn"];
  if (report.checks.some((c) => c.operation === "dfm" && c.findings.length)) return ["DFM 告警", "warn"];
  if (report.warnings.length || report.checks.some((c) => c.findings.length)) return ["门禁告警", "warn"];
  return ["门禁通过", "ok"];
}

function showReport(report, label) {
  const details = $("gateDetails");
  details.replaceChildren(element("p", "muted", report.name));
  $("gateTitle").textContent = "CAD 门禁 · " + label;
  const warning = (text) => details.append(element("p", "warn", text));
  if (report.matches_export === false) warning("当前模型与报告记录的导出文件不符，以下为该报告的历史结果。");
  if (report.matches_export === null) warning("按文件名匹配，报告未提供该文件的校验值。");
  if (report.error) warning(report.error);
  report.warnings.forEach(warning);

  function section(title, rows) {
    const block = element("section", "");
    block.append(element("h2", "", title));
    for (const row of rows.filter(Boolean)) block.append(element("p", "", row));
    details.append(block);
  }
  const size = (values) => values && values.join(" × ") + " mm";
  const metric = (name, value, unit = "") => value != null && `${name} ${value}${unit}`;
  section("模型尺寸", [
    size(report.size_mm) || "未记录",
    metric("体积", report.volume_mm3, " mm³"),
    metric("预估支撑", report.support_mm3, " mm³"),
  ]);
  for (const check of report.checks) {
    const name = check.operation === "dfm" ? "DFM" : "干涉检查";
    section([name, check.id].filter(Boolean).join(" · "), [
      check.incomplete && "存在未完成的检查或干涉",
      check.summary || (!check.incomplete && !check.findings.length && "未发现告警"),
      ...check.findings,
    ]);
  }
  for (const mesh of report.meshes) {
    const result = mesh.watertight == null ? "水密性未记录" : mesh.watertight ? "水密" : "非水密";
    section("STL 回读 · " + mesh.name, [
      [result, size(mesh.size_mm), metric("体积", mesh.volume_mm3, " mm³")].filter(Boolean).join(" · "),
      [metric("三角形", mesh.triangles), metric("边界边", mesh.boundary_edges),
        metric("非流形边", mesh.non_manifold_edges)].filter(Boolean).join(" · "),
    ]);
  }
  $("gateDialog").showModal();
}

export async function loadReport(model, signal) {
  const button = $("gateBtn");
  button.hidden = true;
  if (model.kind === "slice") return;
  const { report } = await apiJson("/api/cad-report/" + encodeRelPath(model.rel), { signal });
  if (!report || signal.aborted) return;
  const [label, status] = verdict(report);
  button.className = status;
  button.replaceChildren(icon(status === "ok" ? "shield" : "warning"), label);
  button.title = report.name;
  button.onclick = () => showReport(report, label);
  button.hidden = false;
}
