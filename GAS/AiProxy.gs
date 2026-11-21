/**
 * LabMana — GAS Gemini Proxy (AiProxy.gs)
 * Nhận yêu cầu `ai_chat` từ client, kiểm tra allowlist model + giới hạn kích thước,
 * gắn GEMINI_API_KEY qua header `x-goog-api-key` (không đặt trong URL),
 * và chuyển các mã quá tải / model không tồn tại (404/429/500/502/503/504) thành `UPSTREAM` kèm `upstream_status`.
 */

const MAX_AI_CONTENTS_CHARS_ = 60000;
const MAX_AI_OUTPUT_TOKENS_ = 8192;
const MAX_AI_MESSAGES_ = 60;
const FALLBACK_UPSTREAM_STATUSES_ = Object.freeze([404, 429, 500, 502, 503, 504]);

function measurePartsChars_(parts) {
  if (!Array.isArray(parts) || !parts.length) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Mỗi lượt hội thoại phải có mảng parts hợp lệ.");
  }
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || typeof part !== "object") {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Phần tử part trong contents không hợp lệ.");
    }
    if (typeof part.text === "string") {
      total += part.text.length;
    } else if (part.functionCall && typeof part.functionCall === "object") {
      total += JSON.stringify(part.functionCall).length;
    } else if (part.functionResponse && typeof part.functionResponse === "object") {
      total += JSON.stringify(part.functionResponse).length;
    } else {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Chỉ hỗ trợ nội dung văn bản hoặc lời gọi hàm hợp lệ.");
    }
  }
  return total;
}

function validateAiChatInput_(req, cfg) {
  if (!req || typeof req !== "object") {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu dữ liệu yêu cầu AI.");
  }
  const allowedModels = (cfg && Array.isArray(cfg.geminiModels) && cfg.geminiModels.length)
    ? cfg.geminiModels
    : DEFAULT_GEMINI_MODELS_;

  const model = String(req.model || "").trim();
  if (!model || !/^[A-Za-z0-9._-]{3,80}$/.test(model)) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Tên mô hình AI không hợp lệ.");
  }
  if (allowedModels.indexOf(model) < 0) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Mô hình AI không nằm trong danh sách được phép.");
  }

  if (!Array.isArray(req.contents) || !req.contents.length) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thiếu nội dung câu hỏi (contents).");
  }
  if (req.contents.length > MAX_AI_MESSAGES_) {
    throw AppError_(ERROR_CODES_.BAD_REQUEST, "Số lượt hội thoại gửi kèm vượt quá giới hạn cho phép.");
  }

  let totalChars = 0;
  const contents = req.contents.map(item => {
    if (!item || typeof item !== "object") {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Cấu trúc contents không hợp lệ.");
    }
    const role = String(item.role || "user").trim();
    if (role !== "user" && role !== "model" && role !== "function") {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Vai trò (role) trong contents không hợp lệ.");
    }
    totalChars += measurePartsChars_(item.parts);
    return { role: role, parts: item.parts };
  });

  let systemInstruction = null;
  const rawSys = req.system_instruction !== undefined ? req.system_instruction : req.systemInstruction;
  if (typeof rawSys === "string" && rawSys.trim()) {
    totalChars += rawSys.length;
    systemInstruction = { parts: [{ text: rawSys }] };
  } else if (rawSys && typeof rawSys === "object" && Array.isArray(rawSys.parts) && rawSys.parts.length) {
    totalChars += measurePartsChars_(rawSys.parts);
    systemInstruction = { parts: rawSys.parts };
  }

  if (totalChars > MAX_AI_CONTENTS_CHARS_) {
    throw AppError_(ERROR_CODES_.TOO_LARGE, "Nội dung gửi tới AI vượt quá giới hạn 60.000 ký tự.");
  }

  let tools = null;
  if (req.tools !== undefined && req.tools !== null) {
    if (!Array.isArray(req.tools) || req.tools.length > 16) {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Danh sách tools không hợp lệ.");
    }
    const toolsJson = JSON.stringify(req.tools);
    if (toolsJson.length > 30000) {
      throw AppError_(ERROR_CODES_.TOO_LARGE, "Khai báo tools vượt quá kích thước cho phép.");
    }
    tools = req.tools;
  }

  const rawGen = req.generationConfig && typeof req.generationConfig === "object" ? req.generationConfig : {};
  const generationConfig = {};
  if (rawGen.temperature !== undefined && rawGen.temperature !== null) {
    const temp = Number(rawGen.temperature);
    if (!Number.isFinite(temp) || temp < 0 || temp > 2) {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thông số temperature không hợp lệ.");
    }
    generationConfig.temperature = temp;
  }
  if (rawGen.maxOutputTokens !== undefined && rawGen.maxOutputTokens !== null) {
    const maxTok = Number(rawGen.maxOutputTokens);
    if (!Number.isFinite(maxTok) || maxTok < 1 || maxTok > MAX_AI_OUTPUT_TOKENS_) {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "maxOutputTokens phải nằm trong khoảng 1–8192.");
    }
    generationConfig.maxOutputTokens = Math.floor(maxTok);
  } else {
    generationConfig.maxOutputTokens = 2048;
  }
  if (rawGen.thinkingConfig && typeof rawGen.thinkingConfig === "object" && rawGen.thinkingConfig.thinkingBudget != null) {
    const budget = Number(rawGen.thinkingConfig.thinkingBudget);
    if (!Number.isFinite(budget) || budget < 0 || budget > 24576) {
      throw AppError_(ERROR_CODES_.BAD_REQUEST, "Thông số thinkingBudget không hợp lệ.");
    }
    generationConfig.thinkingConfig = { thinkingBudget: Math.floor(budget) };
  }

  return {
    model: model,
    systemInstruction: systemInstruction,
    contents: contents,
    tools: tools,
    generationConfig: generationConfig
  };
}

function extractCandidateText_(cand) {
  const parts = (cand && cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  return parts.map(part => (typeof part.text === "string" ? part.text : "")).join("").trim();
}

function extractFunctionCalls_(cand) {
  const parts = (cand && cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  const calls = [];
  parts.forEach(part => {
    if (part && part.functionCall && typeof part.functionCall === "object") {
      calls.push(part.functionCall);
    }
  });
  return calls;
}

function handleAiChat_(req, cfg) {
  const activeCfg = cfg || getConfig_();
  const clean = validateAiChatInput_(req, activeCfg);

  if (!activeCfg.geminiApiKey || activeCfg.geminiApiKey.indexOf("YOUR_") === 0 || activeCfg.geminiApiKey.indexOf("DÁN_") === 0) {
    console.error("[LabMana GAS][AiProxy] Chưa cấu hình GEMINI_API_KEY trong Script Properties.");
    throw AppError_(
      ERROR_CODES_.UPSTREAM,
      "Máy chủ chưa cấu hình khóa Gemini API. Quản trị viên hãy kiểm tra Script Properties.",
      { upstream_status: 500 }
    );
  }

  consumeDailyGeminiCap_(activeCfg);

  const geminiBody = {
    contents: clean.contents,
    generationConfig: clean.generationConfig
  };
  if (clean.systemInstruction) {
    geminiBody.system_instruction = clean.systemInstruction;
  }
  if (clean.tools && clean.tools.length) {
    geminiBody.tools = clean.tools;
  }

  const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(clean.model) + ":generateContent";

  let resp;
  try {
    resp = UrlFetchApp.fetch(endpoint, {
      method: "post",
      contentType: "application/json",
      headers: {
        "x-goog-api-key": activeCfg.geminiApiKey
      },
      payload: JSON.stringify(geminiBody),
      muteHttpExceptions: true
    });
  } catch (fetchErr) {
    console.error("[LabMana GAS][AiProxy] Lỗi mạng khi gọi Gemini:", fetchErr);
    throw AppError_(
      ERROR_CODES_.UPSTREAM,
      "Không kết nối được dịch vụ Gemini lúc này. Vui lòng thử lại sau.",
      { upstream_status: 503 }
    );
  }

  const status = resp.getResponseCode();
  const rawBody = resp.getContentText() || "";
  let data = null;
  try { data = JSON.parse(rawBody); } catch (e) { data = null; }

  if (status !== 200) {
    const upstreamMsg = (data && data.error && data.error.message) ? String(data.error.message).slice(0, 300) : "";
    console.error("[LabMana GAS][AiProxy] Gemini trả HTTP " + status + " cho model " + clean.model + ": " + upstreamMsg);

    if (FALLBACK_UPSTREAM_STATUSES_.indexOf(status) >= 0) {
      const friendly = status === 429
        ? "Mô hình AI đang hết hạn mức lượt gọi tạm thời."
        : status === 404
          ? "Mô hình AI được chọn hiện không khả dụng trên máy chủ Google."
          : "Dịch vụ Gemini đang quá tải tạm thời.";
      throw AppError_(ERROR_CODES_.UPSTREAM, friendly, { upstream_status: status });
    }

    if (status === 401 || status === 403) {
      throw AppError_(
        ERROR_CODES_.UPSTREAM,
        "Khóa Gemini API trên máy chủ không hợp lệ hoặc bị từ chối quyền truy cập.",
        { upstream_status: status }
      );
    }

    if (status === 400) {
      throw AppError_(
        ERROR_CODES_.BAD_REQUEST,
        "Yêu cầu gửi tới mô hình AI không hợp lệ. Hãy thử rút gọn câu hỏi.",
        { upstream_status: 400 }
      );
    }

    throw AppError_(
      ERROR_CODES_.UPSTREAM,
      "Dịch vụ AI phản hồi lỗi ngoài dự kiến. Vui lòng thử lại.",
      { upstream_status: status }
    );
  }

  if (!data || typeof data !== "object") {
    console.error("[LabMana GAS][AiProxy] Phản hồi HTTP 200 nhưng JSON rỗng/hỏng.");
    throw AppError_(ERROR_CODES_.UPSTREAM, "Phản hồi từ dịch vụ AI không hợp lệ.", { upstream_status: 502 });
  }

  const cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
  return {
    model: clean.model,
    text: extractCandidateText_(cand),
    finishReason: (cand && cand.finishReason) || "",
    functionCalls: extractFunctionCalls_(cand),
    candidates: Array.isArray(data.candidates) ? data.candidates : [],
    promptFeedback: data.promptFeedback || null,
    usageMetadata: data.usageMetadata || null
  };
}
