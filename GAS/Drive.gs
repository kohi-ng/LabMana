/**
 * LabMana — GAS Google Drive Operations & Input Validation (Drive.gs)
 * Chứa các hàm thuần kiểm tra đầu vào (test được bằng Node) và nghiệp vụ lưu/xóa/xem ảnh trên Drive.
 */

const ALLOWED_UPLOAD_KINDS_ = Object.freeze(["plan", "log"]);
const ALLOWED_IMAGE_MIMES_ = Object.freeze([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/tiff"
]);
const FILE_ID_REGEX_ = /^[A-Za-z0-9_-]{10,100}$/;
const IN_ROOT_CACHE_TTL_SEC_ = 600;       // 10 phút
const UPLOAD_IDEMPOTENCY_TTL_SEC_ = 21600; // 6 giờ
const FOLDER_LOCK_WAIT_MS_ = 10000;       // ~10 giây

function sanitizeText_(value, maxLength) {
  return String(value == null ? "" : value).trim().slice(0, maxLength);
}

function sanitize_(s) {
  return String(s || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/:*?"<>|]+/g, "-").trim().slice(0, 60) || "khong-ten";
}

function sanitizeMeta_(meta) {
  const src = meta && typeof meta === "object" ? meta : {};
  return {
    expTitle: sanitizeText_(src.expTitle, 120),
    sectionName: sanitizeText_(src.sectionName, 120),
    stepLabel: sanitizeText_(src.stepLabel, 32),
    runName: sanitizeText_(src.runName, 120)
  };
}

function isValidFileId_(fileId) {
  return typeof fileId === "string" && FILE_ID_REGEX_.test(fileId.trim());
}

function validateFileId_(fileId) {
  const clean = typeof fileId === "string" ? fileId.trim() : "";
  if (!clean) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu mã ảnh (file_id).");
  }
  if (!FILE_ID_REGEX_.test(clean)) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Mã ảnh Drive không hợp lệ.");
  }
  return clean;
}

function estimateBase64Bytes_(b64) {
  const len = b64.length;
  if (!len) return 0;
  let padding = 0;
  if (b64.endsWith("==")) padding = 2;
  else if (b64.endsWith("=")) padding = 1;
  return Math.floor((len * 3) / 4) - padding;
}

function validateUploadInput_(req, maxUploadBytes) {
  if (!req || typeof req !== "object") {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu dữ liệu tải ảnh.");
  }
  const maxBytes = Number.isFinite(maxUploadBytes) && maxUploadBytes > 0
    ? maxUploadBytes
    : DEFAULT_MAX_UPLOAD_BYTES_;

  const kind = String(req.kind || "").trim();
  if (ALLOWED_UPLOAD_KINDS_.indexOf(kind) < 0) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Loại ảnh tải lên không hợp lệ (chỉ nhận plan hoặc log).");
  }

  let mime = String(req.mime || "").trim().toLowerCase().split(";")[0].trim();
  if (mime === "image/jpg") mime = "image/jpeg";
  if (ALLOWED_IMAGE_MIMES_.indexOf(mime) < 0) {
    throw AppError_(ERROR_CODES_.BAD_MIME, "Định dạng ảnh không được hỗ trợ.");
  }

  if (typeof req.base64 !== "string" || !req.base64.trim()) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu dữ liệu ảnh (base64).");
  }
  const cleanBase64 = req.base64.replace(/\s+/g, "");
  const maxBase64Chars = Math.ceil((maxBytes * 4) / 3);
  if (cleanBase64.length > maxBase64Chars || estimateBase64Bytes_(cleanBase64) > maxBytes) {
    throw AppError_(ERROR_CODES_.TOO_LARGE, "Dung lượng ảnh vượt quá giới hạn cho phép.");
  }
  if (cleanBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Dữ liệu base64 của ảnh không hợp lệ.");
  }

  const rawUploadId = sanitizeText_(req.upload_id, 80).replace(/[^A-Za-z0-9_-]/g, "");
  return {
    kind: kind,
    mime: mime,
    base64: cleanBase64,
    uploadId: rawUploadId,
    meta: sanitizeMeta_(req.meta),
    fileName: sanitizeText_(req.file_name, 160),
    originalName: sanitizeText_(req.original_name, 160)
  };
}

function buildFolderPath_(kind, meta) {
  const safeMeta = sanitizeMeta_(meta);
  if (kind === "plan") return ["KeHoach", sanitize_(safeMeta.expTitle)];
  return ["ThucHien", sanitize_(safeMeta.expTitle), sanitize_(safeMeta.runName)];
}

function fileExtension_(fileName, mime) {
  const match = String(fileName || "").match(/\.([a-z0-9]{1,8})$/i);
  if (match) return match[1].toLowerCase();
  const extensions = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    "image/gif": "gif", "image/heic": "heic", "image/heif": "heif",
    "image/bmp": "bmp", "image/tiff": "tif"
  };
  return extensions[mime] || "img";
}

function buildFileName_(kind, meta, requestedName, originalName, mime) {
  const safeMeta = sanitizeMeta_(meta);
  const ts = Utilities.formatDate(new Date(), "Asia/Ho_Chi_Minh", "yyyyMMdd_HHmmss");
  const originalExtension = fileExtension_(originalName, mime);
  const requested = sanitizeText_(requestedName, 160);
  const extensionMatch = requested.match(/\.([a-z0-9]{1,8})$/i);
  const extension = extensionMatch ? extensionMatch[1].toLowerCase() : originalExtension;
  const customName = extensionMatch ? requested.slice(0, -extensionMatch[0].length) : requested;
  const nameParts = kind === "plan"
    ? [safeMeta.expTitle, safeMeta.sectionName, customName]
    : [safeMeta.expTitle, safeMeta.sectionName, safeMeta.stepLabel, customName];
  const prefix = nameParts.filter(part => String(part || "").trim()).map(sanitize_).join("_");
  return (prefix || "anh-thi-nghiem") + "_" + ts + "." + extension;
}

function getOrCreateChild_(parent, name) {
  const it = parent.getFoldersByName(name);
  while (it.hasNext()) {
    const folder = it.next();
    if (!folder.isTrashed()) return folder;
  }
  return parent.createFolder(name);
}

function getOrCreateSubFolder_(rootFolderId, pathParts) {
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    lock.waitLock(FOLDER_LOCK_WAIT_MS_);
    locked = true;
  } catch (err) {
    console.error("[LabMana GAS][Drive] Không lấy được khóa tạo thư mục:", err);
    throw AppError_(ERROR_CODES_.INTERNAL, "Hệ thống lưu trữ đang bận, vui lòng thử lại sau giây lát.");
  }
  try {
    let folder = DriveApp.getFolderById(rootFolderId);
    pathParts.forEach(name => { folder = getOrCreateChild_(folder, name); });
    return folder;
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (e) { /* ignore */ }
    }
  }
}

function driveImageUrl_(id) {
  return "https://drive.google.com/thumbnail?id=" + encodeURIComponent(id) + "&sz=w1600";
}

function escapeHtmlAttr_(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isInRootFolder_(file, rootFolderId) {
  const resolvedRoot = rootFolderId || requireRootFolderId_();
  const fileId = file.getId();
  if (fileId === resolvedRoot) return true;

  const cache = CacheService.getScriptCache();
  const cacheKey = "inroot:" + resolvedRoot + ":" + fileId;
  if (cache) {
    const hit = cache.get(cacheKey);
    if (hit === "1") return true;
    if (hit === "0") return false;
  }

  const rootActualId = DriveApp.getFolderById(resolvedRoot).getId();
  const pending = [];
  const parents = file.getParents();
  while (parents.hasNext()) pending.push(parents.next());
  const visited = {};
  let inside = false;
  while (pending.length) {
    const folder = pending.pop();
    const id = folder.getId();
    if (id === rootActualId) { inside = true; break; }
    if (visited[id]) continue;
    visited[id] = true;
    const ancestors = folder.getParents();
    while (ancestors.hasNext()) pending.push(ancestors.next());
  }

  if (cache) {
    try { cache.put(cacheKey, inside ? "1" : "0", IN_ROOT_CACHE_TTL_SEC_); } catch (e) { /* ignore */ }
  }
  return inside;
}

function uploadPayload_(file, shareError) {
  const id = file.getId();
  return {
    file_id: id,
    name: file.getName(),
    url: driveImageUrl_(id),
    share_error: shareError || ""
  };
}

function handleUpload_(req, cfg) {
  const activeCfg = cfg || getConfig_();
  const clean = validateUploadInput_(req, activeCfg.maxUploadBytes);
  const rootFolderId = requireRootFolderId_(activeCfg);

  const cache = CacheService.getScriptCache();
  const uploadKey = clean.uploadId ? "up:" + clean.uploadId : "";
  if (cache && uploadKey) {
    const cachedId = cache.get(uploadKey);
    if (cachedId) {
      try {
        const existing = DriveApp.getFileById(cachedId);
        if (!existing.isTrashed()) return uploadPayload_(existing, "");
      } catch (e) { /* file đã xóa tay -> tạo mới bình thường */ }
    }
  }

  const bytes = Utilities.base64Decode(clean.base64);
  if (!bytes || bytes.length > activeCfg.maxUploadBytes) {
    throw AppError_(ERROR_CODES_.TOO_LARGE, "Dung lượng ảnh sau giải mã vượt quá giới hạn cho phép.");
  }

  const folder = getOrCreateSubFolder_(rootFolderId, buildFolderPath_(clean.kind, clean.meta));
  const targetName = buildFileName_(clean.kind, clean.meta, clean.fileName, clean.originalName, clean.mime);
  const blob = Utilities.newBlob(bytes, clean.mime, targetName);
  const file = folder.createFile(blob);

  let shareError = "";
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (err) {
    console.warn("[LabMana GAS][Drive] setSharing lỗi cho " + file.getId() + ":", err);
    shareError = "Tài khoản Drive hạn chế chia sẻ công khai bằng liên kết.";
  }

  if (cache) {
    try {
      if (uploadKey) cache.put(uploadKey, file.getId(), UPLOAD_IDEMPOTENCY_TTL_SEC_);
      cache.put("inroot:" + rootFolderId + ":" + file.getId(), "1", IN_ROOT_CACHE_TTL_SEC_);
    } catch (e) { /* cache lỗi không được chặn upload */ }
  }

  return uploadPayload_(file, shareError);
}

function handleDelete_(req, cfg) {
  const activeCfg = cfg || getConfig_();
  const fileId = validateFileId_(req && req.file_id);
  const rootFolderId = requireRootFolderId_(activeCfg);

  let file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (err) {
    return { already_gone: true };
  }

  if (!isInRootFolder_(file, rootFolderId)) {
    throw AppError_(ERROR_CODES_.FORBIDDEN_FOLDER, "Ảnh không thuộc thư mục LabMana.");
  }
  if (!file.isTrashed()) {
    file.setTrashed(true);
  }
  return { deleted: true };
}

/**
 * Xử lý GET xem ảnh hoặc kiểm tra trạng thái ảnh (?id=...&check=1).
 * Không yêu cầu id_token, nhưng bắt buộc validateFileId_ + isInRootFolder_ (có cache)
 * và không bao giờ trả String(err) thô.
 */
function handleGetImage_(e, cfg) {
  const activeCfg = cfg || getConfig_();
  const params = (e && e.parameter) || {};
  const rawId = params.id;
  const check = Boolean(params.check);

  if (!rawId) {
    return check
      ? json_(errEnvelope_(AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu tham số id."), "doGet"))
      : HtmlService.createHtmlOutput("Thiếu tham số id.");
  }
  if (!isValidFileId_(rawId)) {
    return check
      ? json_(errEnvelope_(AppError_(ERROR_CODES_.BAD_REQUEST, "Mã ảnh không hợp lệ."), "doGet"))
      : HtmlService.createHtmlOutput("Mã ảnh không hợp lệ.");
  }
  const fileId = rawId.trim();
  const rootFolderId = requireRootFolderId_(activeCfg);

  let file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (err) {
    console.warn("[LabMana GAS][doGet] Không đọc được file " + fileId + ":", err);
    return check
      ? json_(errEnvelope_(AppError_(ERROR_CODES_.NOT_FOUND, "Không tìm thấy ảnh hoặc chưa có quyền truy cập."), "doGet"))
      : HtmlService.createHtmlOutput("Không tìm thấy ảnh hoặc chưa có quyền truy cập.");
  }

  if (!isInRootFolder_(file, rootFolderId)) {
    return check
      ? json_(errEnvelope_(AppError_(ERROR_CODES_.FORBIDDEN_FOLDER, "Ảnh không thuộc thư mục LabMana."), "doGet"))
      : HtmlService.createHtmlOutput("Ảnh không thuộc thư mục LabMana.");
  }

  if (file.isTrashed()) {
    return check
      ? json_(errEnvelope_(AppError_(ERROR_CODES_.NOT_FOUND, "Ảnh đã bị xóa khỏi Google Drive."), "doGet"))
      : HtmlService.createHtmlOutput("Ảnh đã bị xóa khỏi Google Drive.");
  }

  const imageUrl = driveImageUrl_(fileId);
  if (check) {
    return json_(okEnvelope_({ file_id: fileId, name: file.getName(), url: imageUrl }));
  }

  const safeUrl = escapeHtmlAttr_(imageUrl);
  return HtmlService.createHtmlOutput(
    "<!doctype html><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<a href=\"" + safeUrl + "\"><img src=\"" + safeUrl + "\" alt=\"LabMana\" style=\"display:block;max-width:100%;height:auto;margin:auto\"></a>"
  );
}
