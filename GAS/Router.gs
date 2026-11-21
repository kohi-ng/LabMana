/**
 * LabMana — GAS Entry Router (Router.gs)
 * Định tuyến duy nhất cho POST / GET với allowlist hành động chặt chẽ:
 *   upload | delete | create_report | ai_chat | ping
 * (Không có list_files; mọi hành động ngoài allowlist trả BAD_REQUEST.)
 */

const ALLOWED_ACTIONS_ = Object.freeze([
  "upload",
  "delete",
  "create_report",
  "ai_chat",
  "ping"
]);

function parseRequest_(e) {
  const payload = e && e.parameter && e.parameter.payload;
  const contents = e && e.postData && e.postData.contents;
  const raw = payload || contents || "";
  if (!raw || typeof raw !== "string" || !raw.trim()) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu dữ liệu yêu cầu JSON.");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Dữ liệu yêu cầu không phải JSON hợp lệ.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Dữ liệu yêu cầu phải là một đối tượng JSON.");
  }
  return parsed;
}

function doPost(e) {
  try {
    const req = parseRequest_(e);
    const action = String(req.action || "").trim();
    if (ALLOWED_ACTIONS_.indexOf(action) < 0) {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Hành động không hợp lệ.");
    }

    const cfg = getConfig_();

    if (action === "ping") {
      return json_(okEnvelope_({
        status: "ok",
        build: REPORT_BUILD_,
        auth_mode: cfg.authMode,
        require_auth_for_drive: cfg.requireAuthForDrive
      }));
    }

    authenticateAndRateLimit_(action, req, cfg);

    if (action === "upload") {
      return json_(okEnvelope_(handleUpload_(req, cfg)));
    }
    if (action === "delete") {
      return json_(okEnvelope_(handleDelete_(req, cfg)));
    }
    if (action === "create_report") {
      return json_(okEnvelope_(handleCreateReport_(req.report, cfg)));
    }
    if (action === "ai_chat") {
      return json_(okEnvelope_(handleAiChat_(req, cfg)));
    }

    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Hành động không hợp lệ.");
  } catch (err) {
    return json_(errEnvelope_(err, "doPost"));
  }
}

function doGet(e) {
  try {
    return handleGetImage_(e, getConfig_());
  } catch (err) {
    const check = Boolean(e && e.parameter && e.parameter.check);
    if (check) {
      return json_(errEnvelope_(err, "doGet"));
    }
    console.error("[LabMana GAS][doGet]", err && err.stack ? err.stack : err);
    return HtmlService.createHtmlOutput("Không thể xử lý yêu cầu xem ảnh lúc này.");
  }
}
