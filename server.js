require("dotenv").config();
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const app = express();
const PORT = Number(process.env.PORT || 3000);

// SQLite 영구 캐시 데이터베이스
const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "panryeon-cache.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS ai_cache (
    cache_type TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (cache_type, cache_key)
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS search_cache (
    cache_key TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS precedent_text_status (
    precedent_id TEXT PRIMARY KEY,
    has_full_text INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )
`);

const getTextStatus = db.prepare(`
  SELECT has_full_text FROM precedent_text_status
  WHERE precedent_id = ?
`);

const setTextStatus = db.prepare(`
  INSERT INTO precedent_text_status (precedent_id, has_full_text)
  VALUES (?, ?)
  ON CONFLICT(precedent_id)
  DO UPDATE SET
    has_full_text = excluded.has_full_text,
    updated_at = CURRENT_TIMESTAMP
`);
const SEARCH_CACHE_TTL_DAYS = 7;

const getSearchCache = db.prepare(`
  SELECT content FROM search_cache
  WHERE cache_key = ?
    AND updated_at > datetime('now', '-7 days')
`);

const setSearchCache = db.prepare(`
  INSERT INTO search_cache (cache_key, content, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(cache_key)
  DO UPDATE SET
    content = excluded.content,
    updated_at = CURRENT_TIMESTAMP
`);

const deleteExpiredSearchCache = db.prepare(`
  DELETE FROM search_cache
  WHERE updated_at <= datetime('now', '-7 days')
`);

const searchCacheCleanupTimer = setInterval(() => {
  const result = deleteExpiredSearchCache.run();
  console.log(`만료된 검색 캐시 ${result.changes}건 정리`);
}, 60 * 60 * 1000);

searchCacheCleanupTimer.unref();
const CACHE_TTL_DAYS = 30;
const CACHE_TTL_MS = CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;

const getPersistentCache = db.prepare(`
  SELECT content FROM ai_cache
  WHERE cache_type = ? AND cache_key = ?
    AND updated_at > datetime('now', '-30 days')
`);

const setPersistentCache = db.prepare(`
  INSERT INTO ai_cache (cache_type, cache_key, content, updated_at)
  VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(cache_type, cache_key)
  DO UPDATE SET
    content = excluded.content,
    updated_at = CURRENT_TIMESTAMP
`);

const deleteExpiredCache = db.prepare(`
  DELETE FROM ai_cache
  WHERE updated_at <= datetime('now', '-30 days')
`);

const startupCleanup = deleteExpiredCache.run();
console.log(`만료된 캐시 ${startupCleanup.changes}건 정리 완료`);

const cacheCleanupTimer = setInterval(() => {
  const result = deleteExpiredCache.run();
  console.log(`정기 캐시 정리: ${result.changes}건 삭제`);
}, 60 * 60 * 1000);

cacheCleanupTimer.unref();

console.log("SQLite 영구 캐시 데이터베이스 연결 완료");

app.use(express.json());
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "잘못된 JSON 요청 형식입니다." });
  }
  next(err);
});
app.use(express.static(path.join(__dirname, "public")));

app.get("/favicon.ico", (req, res) => res.status(204).end());
// PANRYEON_CORS_PATCHED
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = !origin ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
    /^capacitor:\/\/localhost$/i.test(origin) ||
    /\.onrender\.com$/i.test(origin);

  if (allowed && origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Requested-With");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    hasLawOc: Boolean(process.env.LAW_OC),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  });
});

// 법령정보 API 공통 통신 함수
const lawApiInFlight = new Map();

const lawApiFetch = async (url) => {
  if (lawApiInFlight.has(url)) {
    return lawApiInFlight.get(url);
  }

  const requestPromise = (async () => {
    const retryableStatuses = [429, 500, 502, 503, 504];
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);

      try {
        const response = await fetch(url, {
          signal: controller.signal
        });

        const text = await response.text();

        if (
          !response.ok &&
          retryableStatuses.includes(response.status) &&
          attempt < maxAttempts
        ) {
          console.warn(
            `법령정보 API 재시도: ${response.status}, ${attempt}/${maxAttempts}`
          );
        } else {
          return {
            ok: response.ok,
            status: response.status,
            text: async () => text,
            json: async () => JSON.parse(text)
          };
        }
      } catch (err) {
        if (attempt === maxAttempts) {
          throw err;
        }

        console.warn(
          `법령정보 API 통신 재시도: ${attempt}/${maxAttempts} - ${err.message}`
        );
      } finally {
        clearTimeout(timeout);
      }

      await new Promise(resolve =>
        setTimeout(resolve, attempt * 1000)
      );
    }
  })();

  lawApiInFlight.set(url, requestPromise);

  try {
    return await requestPromise;
  } finally {
    lawApiInFlight.delete(url);
  }
};
// 판례 전문 존재 여부 확인 및 영구 캐시
async function addFullTextStatus(items) {
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];

      if (!item.id) {
        item.hasFullText = null;
        continue;
      }

      const cached = getTextStatus.get(String(item.id));

      if (cached) {
        item.hasFullText = Number(cached.has_full_text) === 1;
        continue;
      }

      try {
        const params = new URLSearchParams({
          OC: process.env.LAW_OC,
          target: "prec",
          type: "JSON",
          ID: String(item.id)
        });

        const response = await lawApiFetch(
          `https://www.law.go.kr/DRF/lawService.do?${params.toString()}`
        );

        if (!response.ok) {
          throw new Error(`상세 조회 실패: ${response.status}`);
        }

        const json = await response.json();
        const detail = json.PrecService || json;
        const fullText = String(detail.판례내용 || "")
          .replace(/<[^>]+>/g, "")
          .trim();

        const hasFullText = fullText.length > 0;

        setTextStatus.run(String(item.id), hasFullText ? 1 : 0);
        item.hasFullText = hasFullText;
      } catch (err) {
        console.warn(`전문 확인 실패 (${item.id}): ${err.message}`);
        item.hasFullText = null;
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(4, items.length) },
      () => worker()
    )
  );

  return items;
}
// v0.3 참조판례 사건번호 역추적 라우트 자리
app.get("/api/prec/resolve-case", async (req, res) => {
  try {
    const oc = process.env.LAW_OC;
    if (!oc) {
      return res.status(400).json({ error: "LAW_OC가 설정되지 않았습니다." });
    }

    const caseNo = String(req.query.nb || "").trim();
    if (!caseNo) {
      return res.status(400).json({ error: "사건번호를 입력하세요." });
    }

    const params = new URLSearchParams({
      OC: oc,
      target: "prec",
      type: "JSON",
      search: "1",
      query: caseNo,
      display: "20",
      page: "1",
      sort: "ddes"
    });

    const response = await lawApiFetch(`https://www.law.go.kr/DRF/lawSearch.do?${params.toString()}`);

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: "법령정보센터 조회 실패" });
    }

    const list = data?.PrecSearch?.prec || data?.prec || [];
    const items = Array.isArray(list) ? list : [list];

    const found = items.find(item =>
      String(item.사건번호 || "").replace(/\s/g, "").toLowerCase() ===
      caseNo.replace(/\s/g, "").toLowerCase()
    );

    if (!found) {
      return res.status(404).json({
        error: "해당 사건번호의 판례를 찾을 수 없습니다."
      });
    }

    const id = String(found.판례일련번호 || found.일련번호 || found.id || "");

    if (!id) {
      return res.status(404).json({
        error: "판례 일련번호를 확인할 수 없습니다."
      });
    }

    res.json({
      id,
      caseNo: found.사건번호 || caseNo,
      title: found.사건명 || ""
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || "사건번호 조회 중 오류가 발생했습니다."
    });
  }
});
app.get("/api/prec/search", async (req, res) => {
  try {
    const oc = process.env.LAW_OC;
    if (!oc) return res.status(400).json({ error: "LAW_OC가 설정되지 않았습니다." });

    const params = new URLSearchParams({
      OC: oc,
      target: "prec",
      type: "JSON",
      query: String(req.query.query || ""),
      search: String(req.query.search || "1"),
      display: String(req.query.display || "20"),
      page: String(req.query.page || "1"),
      sort: String(req.query.sort || "ddes"),
    });
    if (req.query.org) params.set("org", String(req.query.org));
    if (req.query.curt) params.set("curt", String(req.query.curt));
    if (req.query.JO) params.set("JO", String(req.query.JO));
    if (req.query.prncYd) params.set("prncYd", String(req.query.prncYd));

        // 검색 조건을 해시하여 캐시 키 생성
    const searchCacheKey = crypto
      .createHash("sha256")
      .update(params.toString())
      .digest("hex");

    // 기존 검색 결과 확인
    const cachedSearch = getSearchCache.get(searchCacheKey);

    if (cachedSearch) {
      try {
        console.log("판례 검색 캐시 적중");
        const cachedResult = JSON.parse(cachedSearch.content);
        await addFullTextStatus(cachedResult.items || []);
        return res.json(cachedResult);
      } catch {
        console.warn("검색 캐시 오류: 새로 조회합니다.");
      }
    }

    // 캐시가 없으면 법령정보 API 호출
    const url = `https://www.law.go.kr/DRF/lawSearch.do?${params.toString()}`;
    const r = await lawApiFetch(url);
    const text = await r.text();

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return res.status(502).json({ error: "법령 API가 JSON이 아닌 응답을 반환했습니다.", preview: text.slice(0, 200) });
    }

    const searchRoot = json.PrecSearch || json;
    const rawList = searchRoot.prec ?? [];
    const list = Array.isArray(rawList) ? rawList : [rawList];
    const items = list.map((p) => ({
      id: p.판례일련번호 || p.id || "",
      title: p.사건명 || "",
      caseNo: p.사건번호 || "",
      court: p.법원명 || "",
      date: p.선고일자 || "",
      holding: p.판시사항 || "",
      summary: p.판결요지 || "",
    }));

    // 판례 전문 존재 여부 확인
    await addFullTextStatus(items);

    const result = {
      totalCnt: Number(searchRoot.totalCnt || items.length),
      page: Number(req.query.page || 1),
      items,
    };

    // 검색 결과 저장
    setSearchCache.run(searchCacheKey, JSON.stringify(result));

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || "검색 처리 중 오류" });
  }
});
app.get("/api/prec/detail", async (req, res) => {
  try {
    const oc = process.env.LAW_OC;
    if (!oc) return res.status(400).json({ error: "LAW_OC가 설정되지 않았습니다." });

    const id = String(req.query.id || "").trim();
    if (!id) return res.status(400).json({ error: "판례 일련번호(id)가 필요합니다." });

    const params = new URLSearchParams({
      OC: oc,
      target: "prec",
      type: "JSON",
      ID: id,
    });

    const url = `https://www.law.go.kr/DRF/lawService.do?${params.toString()}`;
    const r = await lawApiFetch(url);
    const text = await r.text();

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return res.status(502).json({
        error: "법령 상세 API가 JSON이 아닌 응답을 반환했습니다.",
        preview: text.slice(0, 200),
      });
    }

    const d = json.PrecService || json;
    const stripTags = (v) => String(v ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

    res.json({
      id,
      cached: false,
      title: stripTags(d.사건명 || d.title || ""),
      caseNo: stripTags(d.사건번호 || d.caseNo || ""),
      court: stripTags(d.법원명 || d.court || ""),
      date: stripTags(d.선고일자 || d.date || ""),
      judgmentType: stripTags(d.판결유형 || d.선고 || ""),
      holding: String(d.판시사항 ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(),
      summary: String(d.판결요지 ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(),
      refStatutes: String(d.참조조문 ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(),
      refCases: String(d.참조판례 ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(),
      fullText: String(d.판례내용 ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "본문 조회 중 오류" });
  }
});
class TTLMap extends Map {
  constructor() {
    super();
    this.expirations = new Map();
  }

  set(key, value) {
    super.set(key, value);
    this.expirations.set(key, Date.now() + CACHE_TTL_MS);
    return this;
  }

  has(key) {
    if (this.expirations.get(key) <= Date.now()) {
      this.delete(key);
      return false;
    }
    return super.has(key);
  }

  get(key) {
    if (!this.has(key)) return undefined;
    return super.get(key);
  }

  delete(key) {
    this.expirations.delete(key);
    return super.delete(key);
  }

  clear() {
    this.expirations.clear();
    super.clear();
  }
}

const precedentSummaryCache = new TTLMap();
const precedentExplainCache = new TTLMap();
const relatedCache = new TTLMap();
// 관리자 인증
function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_API_KEY;
  const supplied = req.get("x-admin-key") || "";

  if (!expected || !supplied) {
    return res.status(401).json({
      success: false,
      error: "관리자 인증이 필요합니다."
    });
  }

  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);

  if (
    expectedBuffer.length !== suppliedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) {
    return res.status(403).json({
      success: false,
      error: "관리자 인증키가 올바르지 않습니다."
    });
  }

  next();
}


const cleanPrecText = (value) => String(value ?? "")
  .replace(/<br\s*\/?>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ")
  .trim();

const parseGeminiJSON = (text) => {
  const cleaned = String(text || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first < 0 || last <= first) throw new Error("AI 응답 JSON을 해석할 수 없습니다.");
    return JSON.parse(cleaned.slice(first, last + 1));
  }
};

const geminiInFlight = new Map();

const callGeminiJSON = async (prompt) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY가 설정되지 않았습니다.");

  const promptText = String(prompt);
  const requestKey = crypto
    .createHash("sha256")
    .update(promptText)
    .digest("hex");

  // 동일한 요청이 진행 중이면 기존 요청 결과 공유
  if (geminiInFlight.has(requestKey)) {
    return geminiInFlight.get(requestKey);
  }

  const requestPromise = (async () => {
    const GEMINI_FALLBACK_MODELS = Array.from(new Set([
  process.env.GEMINI_MODEL,
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.0-flash"
].filter(Boolean)));
    const model = GEMINI_FALLBACK_MODELS[0];
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const retryableStatuses = [429, 500, 502, 503, 504];
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000);

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.2
            }
          }),
          signal: controller.signal
        });

        const responseText = await response.text();

        let data;
        try {
          data = JSON.parse(responseText);
        } catch {
          throw new Error("Gemini API가 올바르지 않은 JSON 응답을 반환했습니다.");
        }

        if (!response.ok) {
          const error = new Error(
            data.error?.message || "Gemini API 요청에 실패했습니다."
          );
          error.status = response.status;

          if (
            !retryableStatuses.includes(response.status) ||
            attempt === maxAttempts
          ) {
            throw error;
          }

          console.warn(
            `Gemini API 재시도 예정: ${response.status}, ${attempt}/${maxAttempts}`
          );
        } else {
          const text = data.candidates?.[0]?.content?.parts
            ?.map(part => part.text || "")
            .join("") || "{}";

          return parseGeminiJSON(text);
        }

      } catch (err) {
        const retryable =
          err.name === "AbortError" ||
          !err.status ||
          retryableStatuses.includes(err.status);

        if (!retryable || attempt === maxAttempts) {
          throw err;
        }

        console.warn(
          `Gemini API 요청 재시도: ${attempt}/${maxAttempts} - ${err.message}`
        );
      } finally {
        clearTimeout(timeout);
      }

      await new Promise(resolve =>
        setTimeout(resolve, attempt * 1000)
      );
    }
  })();

  geminiInFlight.set(requestKey, requestPromise);

  try {
    return await requestPromise;
  } finally {
    geminiInFlight.delete(requestKey);
  }
};

// 판례 AI 요약
app.post("/api/prec/summary", async (req, res) => {
  try {
    const d = req.body?.detail || {};
    const id = String(d.id || "").trim();

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "판례 정보가 없습니다."
      });
    }

    if (precedentSummaryCache.has(id)) {
      return res.json({
        success: true,
        summary: precedentSummaryCache.get(id),
        cached: true
      });
    }

    const savedSummary = getPersistentCache.get("summary", id);

    if (savedSummary) {
      precedentSummaryCache.set(id, savedSummary.content);

      return res.json({
        success: true,
        summary: savedSummary.content,
        cached: true
      });
    }


    const source = [
      d.title ? `사건명: ${d.title}` : "",
      d.caseNo ? `사건번호: ${d.caseNo}` : "",
      d.court ? `법원: ${d.court}` : "",
      d.date ? `선고일자: ${d.date}` : "",
      d.holding ? `판시사항: ${cleanPrecText(d.holding)}` : "",
      d.summary ? `판결요지: ${cleanPrecText(d.summary)}` : "",
      d.refStatutes ? `참조조문: ${cleanPrecText(d.refStatutes)}` : "",
      d.fullText ? `판례내용: ${cleanPrecText(d.fullText).slice(0, 12000)}` : ""
    ].filter(Boolean).join("\n\n");

    if (!source.trim()) {
      return res.json({
        success: false,
        summary: "",
        message: "요약할 판례 내용이 없습니다."
      });
    }

    const result = await callGeminiJSON([
      "당신은 대한민국 법률 판례 해설 전문가입니다.",
      "제공된 판례 내용만 근거로 일반인이 이해하기 쉽게 요약하세요.",
      "판례에 없는 사실이나 법률적 판단을 만들어내지 마세요.",
      "사건의 핵심 사실관계, 주요 쟁점, 법원의 판단, 판결의 의미를 설명하세요.",
      "법률 용어는 쉬운 말로 풀어서 설명하세요.",
      "반드시 JSON만 출력하세요.",
      '형식: {"summary":"판례 요약 내용"}',
      source
    ].join("\n\n"));

    const summary = String(result.summary || "").trim();

    if (!summary) {
      return res.json({
        success: false,
        summary: "",
        message: "AI 요약 결과가 비어 있습니다."
      });
    }

    precedentSummaryCache.set(id, summary);
    setPersistentCache.run("summary", id, summary);

    return res.json({
      success: true,
      summary,
      cached: false
    });

  } catch (err) {
    console.error("판례 요약 오류:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "판례 요약 중 오류가 발생했습니다."
    });
  }
});

// 판례 AI 상세 해설
app.post("/api/prec/explain", async (req, res) => {
  try {
    const d = req.body?.detail || {};
    const id = String(req.body?.id || d.id || "").trim();

    if (!id) {
      return res.status(400).json({
        success: false,
        error: "판례 정보가 없습니다."
      });
    }

    if (precedentExplainCache.has(id)) {
      return res.json({
        success: true,
        id,
        explanation: precedentExplainCache.get(id),
        cached: true
      });
    }

    const savedExplanation = getPersistentCache.get("explain", id);

    if (savedExplanation) {
      precedentExplainCache.set(id, savedExplanation.content);

      return res.json({
        success: true,
        id,
        explanation: savedExplanation.content,
        cached: true
      });
    }
    const source = [
      d.title ? `사건명: ${d.title}` : "",
      d.caseNo ? `사건번호: ${d.caseNo}` : "",
      d.court ? `법원: ${d.court}` : "",
      d.date ? `선고일자: ${d.date}` : "",
      d.holding ? `판시사항: ${cleanPrecText(d.holding)}` : "",
      d.summary ? `판결요지: ${cleanPrecText(d.summary)}` : "",
      d.refStatutes ? `참조조문: ${cleanPrecText(d.refStatutes)}` : "",
      d.fullText ? `판례내용: ${cleanPrecText(d.fullText).slice(0, 15000)}` : ""
    ].filter(Boolean).join("\n\n");

    if (!source.trim()) {
      return res.status(400).json({
        success: false,
        error: "해설할 판례 내용이 없습니다."
      });
    }

    const result = await callGeminiJSON([
      "당신은 대한민국 법률 판례를 일반인에게 설명하는 전문 해설가입니다.",
      "제공된 판례 원문에 근거하여 정확하고 이해하기 쉬운 해설을 작성하세요.",
      "판례에 없는 사실관계나 법률적 판단을 만들어내지 마세요.",
      "판결의 결론과 법원의 판단 이유를 구분해서 설명하세요.",
      "판례가 다루지 않은 쟁점은 다루지 않았다고 명시하세요.",
      "법률 용어는 일반인이 이해할 수 있도록 풀어서 설명하세요.",
      "다음 4개 항목으로 구성하세요.",
      "1. 사건의 핵심 내용",
      "2. 주요 법률 쟁점",
      "3. 법원의 판단 및 근거",
      "4. 판례의 의미와 실무상 주의사항",
      "각 항목은 충분히 설명하되 불필요한 반복은 피하세요.",
      "법률 조항이나 판례 번호를 임의로 만들어내지 마세요.",
      "반드시 JSON만 출력하세요.",
      '형식: {"explanation":"1. 사건의 핵심 내용\\n내용\\n2. 주요 법률 쟁점\\n내용\\n3. 법원의 판단 및 근거\\n내용\\n4. 판례의 의미와 실무상 주의사항\\n내용"}',
      source
    ].join("\n\n"));

    const explanation = String(result.explanation || "").trim();

    if (!explanation) {
      return res.status(502).json({
        success: false,
        error: "AI 해설 결과가 비어 있습니다."
      });
    }

    precedentExplainCache.set(id, explanation);
    setPersistentCache.run("explain", id, explanation);

    if (precedentExplainCache.size > 300) {
      const oldestKey = precedentExplainCache.keys().next().value;
      precedentExplainCache.delete(oldestKey);
    }
    return res.json({
      success: true,
      id,
      explanation,
      cached: false
    });

  } catch (err) {
    console.error("판례 AI 해설 오류:", err);

    return res.status(500).json({
      success: false,
      error: err.message || "AI 판례 해설 생성 중 오류가 발생했습니다."
    });
  }
});
// 관련 판례 AI 추천
app.post("/api/prec/related", async (req, res) => {
  try {
    const d = req.body?.detail || {};
    const id = String(d.id || "").trim();
    const oc = process.env.LAW_OC;

    if (!id) {
      return res.status(400).json({
        items: [],
        message: "기준 판례 정보가 없습니다."
      });
    }

    if (!oc) {
      throw new Error("LAW_OC 환경변수가 설정되지 않았습니다.");
    }

    if (relatedCache.has(id)) {
      return res.json({
        ...relatedCache.get(id),
        cached: true
      });
    }

    const savedRelated = getPersistentCache.get("related", id);

    if (savedRelated) {
      const relatedResult = JSON.parse(savedRelated.content);
      relatedCache.set(id, relatedResult);

      return res.json({
        ...relatedResult,
        cached: true
      });
    }


    const source = [
      `사건명: ${d.title || ""}`,
      `사건번호: ${d.caseNo || ""}`,
      `법원: ${d.court || ""}`,
      `선고일자: ${d.date || ""}`,
      `판시사항: ${cleanPrecText(d.holding).slice(0, 3000)}`,
      `판결요지: ${cleanPrecText(d.summary).slice(0, 3000)}`,
      `참조조문: ${cleanPrecText(d.refStatutes).slice(0, 2000)}`,
      `판례내용: ${cleanPrecText(d.fullText).slice(0, 7000)}`
    ].join("\n");

    const plan = await callGeminiJSON([
      "당신은 대한민국 법률 판례 검색 전문가입니다.",
      "기준 판례의 핵심 법률 쟁점을 분석하고 유사 판례 검색어를 만드세요.",
      "사건명이나 표면적인 단어보다 사실관계와 법적 쟁점을 우선하세요.",
      "검색어는 실제 판례 검색에 적합한 구체적인 법률 용어로 작성하세요.",
      "서로 중복되지 않는 검색어를 최대 3개 작성하세요.",
      "기준 판례에 없는 사실은 추가하지 마세요.",
      "반드시 JSON만 출력하세요.",
      '형식: {"queries":["검색어1","검색어2","검색어3"],"issues":["쟁점1","쟁점2"]}',
      source
    ].join("\n\n"));

    const queries = [...new Set(
      (Array.isArray(plan.queries) ? plan.queries : [])
        .map(q => String(q || "").trim())
        .filter(Boolean)
    )].slice(0, 3);

    if (!queries.length) {
      return res.json({
        items: [],
        message: "AI가 관련 판례 검색어를 생성하지 못했습니다."
      });
    }

    const searchPromises = queries.map(async query => {
      const params = new URLSearchParams({
        OC: oc,
        target: "prec",
        type: "JSON",
        query,
        search: "2",
        display: "20",
        page: "1",
        sort: "ddes"
      });

      const response = await lawApiFetch(`https://www.law.go.kr/DRF/lawSearch.do?${params.toString()}`);

      if (!response.ok) {
        throw new Error(`판례 검색 API 오류: ${response.status}`);
      }

      const json = await response.json();
      const root = json.PrecSearch || json;
      const raw = root.prec ?? [];
      const list = Array.isArray(raw) ? raw : [raw];

      return list.map(p => ({
        id: String(p.판례일련번호 || p.id || ""),
        title: p.사건명 || "",
        caseNo: p.사건번호 || "",
        court: p.법원명 || "",
        date: p.선고일자 || "",
        holding: cleanPrecText(p.판시사항),
        summary: cleanPrecText(p.판결요지)
      }));
    });

    const searchResults = await Promise.allSettled(searchPromises);
    const candidates = [];
    const seen = new Set();

    for (const result of searchResults) {
      if (result.status !== "fulfilled") continue;

      for (const item of result.value) {
        if (!item.id || item.id === id || seen.has(item.id)) continue;
        seen.add(item.id);
        candidates.push(item);
      }
    }

    if (!candidates.length) {
      return res.json({
        items: [],
        message: "검색된 관련 판례가 없습니다."
      });
    }

    const detailResults = await Promise.allSettled(
      candidates.slice(0, 10).map(async item => {
        const params = new URLSearchParams({
          OC: oc,
          target: "prec",
          type: "JSON",
          ID: item.id
        });

        const response = await lawApiFetch(`https://www.law.go.kr/DRF/lawService.do?${params.toString()}`);

        if (!response.ok) throw new Error("상세 판례 조회 실패");

        const json = await response.json();
        const detail = json.PrecService || json;

        return {
          ...item,
          holding: cleanPrecText(detail.판시사항 || item.holding),
          summary: cleanPrecText(detail.판결요지 || item.summary),
          refStatutes: cleanPrecText(detail.참조조문),
          fullText: cleanPrecText(detail.판례내용).slice(0, 5000)
        };
      })
    );

    const detailedCandidates = detailResults
      .filter(r => r.status === "fulfilled")
      .map(r => r.value)
      .filter(item => item.holding || item.summary || item.refStatutes || item.fullText);

    if (!detailedCandidates.length) {
      return res.json({
        items: [],
        message: "관련 판례의 상세 내용을 가져오지 못했습니다."
      });
    }

    const comparisonData = await callGeminiJSON([
      "당신은 대한민국 법률 판례 비교 분석 전문가입니다.",
      "기준 판례와 후보 판례를 비교하여 실질적인 유사도를 평가하세요.",
      "사건명이나 단어가 비슷하다는 이유만으로 높은 점수를 주지 마세요.",
      "사실관계, 법적 쟁점, 적용 법령, 판결 논리를 각각 평가하세요.",
      "각 항목 점수는 사실관계 30점, 법적 쟁점 30점, 적용 법령 20점, 판결 논리 20점입니다.",
      "총점은 네 점수의 합계이며 100점을 초과할 수 없습니다.",
      "추천 이유와 각 항목의 설명을 구체적으로 작성하세요.",
      "기준 판례와 실질적으로 관련성이 낮으면 낮은 점수를 부여하세요.",
      "후보 판례에 없는 내용을 추측하지 마세요.",
      "반드시 JSON만 출력하세요.",
      '형식: {"items":[{"id":"판례일련번호","score":85,"scoreDetails":{"facts":25,"issues":25,"law":17,"reasoning":18},"reason":"추천 이유","similarity":{"facts":{"explanation":"설명"},"issues":{"explanation":"설명"},"law":{"explanation":"설명"},"reasoning":{"explanation":"설명"}}}]}',
      `기준 판례:\n${source}`,
      `후보 판례:\n${JSON.stringify(detailedCandidates.map(item => ({
        id: item.id,
        title: item.title,
        caseNo: item.caseNo,
        court: item.court,
        date: item.date,
        holding: item.holding.slice(0, 2000),
        summary: item.summary.slice(0, 2000),
        refStatutes: item.refStatutes.slice(0, 1000),
        fullText: item.fullText.slice(0, 2000)
      })))}`,
      "후보 판례에 포함된 ID만 사용하세요."
    ].join("\n\n"));

    const candidateMap = new Map(
      detailedCandidates.map(item => [String(item.id), item])
    );

    const items = (Array.isArray(comparisonData.items) ? comparisonData.items : [])
      .filter(item => candidateMap.has(String(item.id)))
      .map(item => {
        const original = candidateMap.get(String(item.id));
        const details = item.scoreDetails || {};

        const scoreDetails = {
          facts: Math.max(0, Math.min(30, Number(details.facts) || 0)),
          issues: Math.max(0, Math.min(30, Number(details.issues) || 0)),
          law: Math.max(0, Math.min(20, Number(details.law) || 0)),
          reasoning: Math.max(0, Math.min(20, Number(details.reasoning) || 0))
        };

        const score = Object.values(scoreDetails).reduce((a, b) => a + b, 0);

        return {
          id: original.id,
          title: original.title,
          caseNo: original.caseNo,
          court: original.court,
          date: original.date,
          score,
          scoreDetails,
          reason: String(item.reason || ""),
          similarity: item.similarity || {}
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const result = {
      items,
      message: items.length ? "" : "유사한 판례를 찾지 못했습니다."
    };

    relatedCache.set(id, result);
    setPersistentCache.run("related", id, JSON.stringify(result));

    return res.json({
      ...result,
      cached: false
    });

  } catch (err) {
    console.error("관련 판례 추천 오류:", err);
    return res.status(500).json({
      items: [],
      message: err.message || "관련 판례 추천 중 오류가 발생했습니다."
    });
  }
});
app.post("/api/prec/smart-search", async (req, res) => {
  try {
    const oc = process.env.LAW_OC;

    if (!oc) {
      return res.status(400).json({ error: "LAW_OC가 설정되지 않았습니다." });
    }

    const rawQuery = String(req.body?.query || req.body?.question || "").trim();

    if (!rawQuery) {
      return res.status(400).json({ error: "검색어를 입력해 주세요." });
    }

    const warnings = [];
    let plan = {
      intentSummary: rawQuery,
      queries: [rawQuery],
      issueTerms: [],
      legalConcepts: [],
      law: "",
      searchType: "2"
    };

    let analysisMethod = "fallback";

    // AI 요청에 시간 제한 적용
    const withTimeout = async (promise, ms = 20000) => {
      let timer;

      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("AI 요청 시간 초과")),
              ms
            );
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    // 1단계: AI 법률 쟁점 분석 및 검색어 생성
    try {
      const analyzed = await withTimeout(
        callGeminiJSON([
          "당신은 대한민국 법률 판례 검색 전문가입니다.",
          "사용자의 질문에서 핵심 사실관계와 법률적 쟁점을 분석하세요.",
          "표면적인 단어보다 실제 법률 개념과 판단 기준을 우선하세요.",
          "질문에 없는 사실을 추가하거나 법률적 결론을 단정하지 마세요.",
          "서로 의미가 겹치지 않는 판례 검색어를 최대 3개 작성하세요.",
          "핵심 쟁점과 법률 개념도 각각 추출하세요.",
          "반드시 JSON만 출력하세요.",
          '형식: {"intentSummary":"핵심 쟁점","queries":["검색어1","검색어2"],"issueTerms":["쟁점1"],"legalConcepts":["법률개념1"],"law":"","searchType":"2"}',
          `사용자 질문: ${rawQuery}`
        ].join("\n\n")),
        20000
      );

      plan = { ...plan, ...analyzed };
      analysisMethod = "ai";

    } catch (err) {
      warnings.push(`AI 쟁점 분석 실패: ${err.message}`);
    }

    const queries = [
      ...new Set(
        (Array.isArray(plan.queries) ? plan.queries : [])
          .map(q => String(q || "").trim())
          .filter(Boolean)
      )
    ].slice(0, 3);

    // AI 검색어 생성 실패 시 원문 검색어 사용
    if (!queries.length) {
      queries.push(rawQuery);
      warnings.push("AI 검색어 대신 원문 검색어를 사용했습니다.");
    }

    const searchType = ["1", "2", "3"].includes(String(plan.searchType))
      ? String(plan.searchType)
      : "2";

    const searchPage = Math.max(1, Number(req.body?.page) || 1);
    const display = Math.min(100, Math.max(1, Number(req.body?.display) || 20));

    // 2단계: 법률정보 API에서 후보 판례 수집
    const searchPromises = queries.map(async query => {
      const params = new URLSearchParams({
        OC: oc,
        target: "prec",
        type: "JSON",
        query,
        search: searchType,
        display: String(display),
        page: String(searchPage),
        sort: String(req.body?.sort || "ddes")
      });

      if (req.body?.org) params.set("org", String(req.body.org));
      if (req.body?.curt) params.set("curt", String(req.body.curt));
      if (req.body?.JO) params.set("JO", String(req.body.JO));
      if (req.body?.prncYd) params.set("prncYd", String(req.body.prncYd));

      const response = await lawApiFetch(`https://www.law.go.kr/DRF/lawSearch.do?${params.toString()}`);

      if (!response.ok) {
        throw new Error(`판례 API 응답 오류: ${response.status}`);
      }

      const json = await response.json();
      const root = json.PrecSearch || json;
      const rawList = root.prec ?? [];
      const list = Array.isArray(rawList) ? rawList : [rawList];

      return list.map(p => ({
        id: String(p.판례일련번호 || p.id || ""),
        title: p.사건명 || "",
        caseNo: p.사건번호 || "",
        court: p.법원명 || "",
        date: p.선고일자 || "",
        holding: p.판시사항 || "",
        summary: p.판결요지 || ""
      }));
    });

    const searchResults = await Promise.allSettled(searchPromises);
    const mergedItems = [];
    const seen = new Set();

    for (let i = 0; i < searchResults.length; i++) {
      const result = searchResults[i];

      if (result.status === "rejected") {
        warnings.push(`${queries[i]} 검색 실패`);
        continue;
      }

      for (const item of result.value) {
        const key = String(item.id || item.caseNo || item.title).trim();

        if (!key || seen.has(key)) continue;

        seen.add(key);
        mergedItems.push(item);
      }
    }

    if (!mergedItems.length) {
      return res.json({
        originalQuery: rawQuery,
        intentSummary: String(plan.intentSummary || ""),
        queries,
        searchType,
        totalCnt: 0,
        page: searchPage,
        items: [],
        warnings,
        rankingMethod: "none"
      });
    }

    // 3단계: 상세 판례 내용 확보
    const pageSize = 5;
    const pageStart = (searchPage - 1) * pageSize;
    const detailTargets = mergedItems.slice(pageStart, pageStart + pageSize);

    const detailResults = await Promise.allSettled(
      detailTargets.map(async item => {
        if (!item.id) return null;

        const params = new URLSearchParams({
          OC: oc,
          target: "prec",
          type: "JSON",
          ID: String(item.id)
        });

        const response = await lawApiFetch(`https://www.law.go.kr/DRF/lawService.do?${params.toString()}`);

        if (!response.ok) {
          throw new Error(`상세 조회 실패: ${response.status}`);
        }

        const json = await response.json();
        const d = json.PrecService || json;

        return {
          id: item.id,
          holding: cleanPrecText(d.판시사항),
          summary: cleanPrecText(d.판결요지),
          refStatutes: cleanPrecText(d.참조조문),
          fullText: cleanPrecText(d.판례내용)
        };
      })
    );

    const detailMap = new Map();

    detailResults.forEach(result => {
      if (result.status === "fulfilled" && result.value) {
        detailMap.set(result.value.id, result.value);
      }
    });

    // 4단계: 기존 키워드 점수 계산 (AI 장애 대비)
    const normalize = value => String(value || "")
      .toLowerCase()
      .replace(/<[^>]*>/g, " ")
      .replace(/[\s.,·ㆍ/()[\]{}"'“”‘’\-]/g, "");

    const splitTerms = values => [...new Set(
      values.flatMap(v => String(v || "").split(/[\s,，、;；]+/))
        .map(normalize)
        .filter(v => v.length >= 2)
    )];

    const issueTerms = splitTerms([
      ...(Array.isArray(plan.issueTerms) ? plan.issueTerms : []),
      ...(Array.isArray(plan.legalConcepts) ? plan.legalConcepts : []),
      plan.intentSummary,
      ...queries
    ]);

    const fallbackItems = detailTargets.map(item => {
      const detail = detailMap.get(item.id) || {};

      const holding = normalize(detail.holding || item.holding);
      const summary = normalize(detail.summary || item.summary);
      const statutes = normalize(detail.refStatutes);
      const fullText = normalize(detail.fullText);

      const informationScore = [
        holding.length >= 15,
        summary.length >= 15,
        statutes.length >= 5,
        fullText.length >= 100
      ].filter(Boolean).length;

      const hasSubstantiveInfo = informationScore > 0;
      let relevance = 0;

      for (const term of issueTerms) {
        if (holding.includes(term)) relevance += 15;
        if (summary.includes(term)) relevance += 13;
        if (statutes.includes(term)) relevance += 8;
        if (fullText.includes(term)) relevance += 5;
      }

      const matchedTerms = issueTerms.filter(term =>
        holding.includes(term) ||
        summary.includes(term) ||
        statutes.includes(term) ||
        fullText.includes(term)
      ).length;

      if (matchedTerms >= 2) relevance += matchedTerms * 4;
      if (!hasSubstantiveInfo) relevance = -1000;

      return {
        ...item,
        holding: detail.holding || item.holding || "",
        summary: detail.summary || item.summary || "",
        refStatutes: detail.refStatutes || "",
        fullText: detail.fullText || "",
        relevanceScore: relevance + computeNlqScore((typeof query !== "undefined" ? query : (typeof q !== "undefined" ? q : "")), { holding, summary, statutes, fullText }),
        informationScore,
        detailLoaded: detailMap.has(item.id),
        hasSubstantiveInfo
      };
    });

    // 5단계: AI가 실제 판례 적합성 평가
    let rankedItems = fallbackItems;
    let rankingMethod = "fallback";

    if (process.env.GEMINI_API_KEY && fallbackItems.length) {
      try {
        const aiResult = await withTimeout(
          callGeminiJSON([
            "당신은 대한민국 법률 판례의 관련성 평가 전문가입니다.",
            "사용자의 질문과 각 후보 판례의 실질적인 법률적 관련성을 평가하세요.",
            "단순히 검색어가 일치한다는 이유로 높은 점수를 주지 마세요.",
            "사실관계, 법적 쟁점, 적용 법령, 판결 논리를 종합적으로 비교하세요.",
            "각 판례의 관련성 점수는 0~100점입니다.",
            "질문과 쟁점이 실질적으로 다르면 낮은 점수를 부여하세요.",
            "판례에 없는 사실이나 법률적 결론을 만들어내지 마세요.",
            "후보에 포함된 ID만 사용하세요.",
            "반드시 JSON만 출력하세요.",
            '형식: {"items":[{"id":"판례ID","score":90,"reason":"관련성 평가 이유"}]}',
            `사용자 질문: ${rawQuery}`,
            `핵심 쟁점: ${String(plan.intentSummary || "")}`,
            `법률 쟁점: ${JSON.stringify(issueTerms)}`,
            `후보 판례: ${JSON.stringify(fallbackItems.map(item => ({
              id: item.id,
              title: item.title,
              caseNo: item.caseNo,
              court: item.court,
              date: item.date,
              holding: item.holding.slice(0, 2500),
              summary: item.summary.slice(0, 2500),
              refStatutes: item.refStatutes.slice(0, 1500),
              fullText: item.fullText.slice(0, 2500)
            })))}`
          ].join("\n\n")),
          25000
        );

        const scoreMap = new Map();

        for (const item of Array.isArray(aiResult.items) ? aiResult.items : []) {
          const itemId = String(item.id || "");

          if (!fallbackItems.some(candidate => candidate.id === itemId)) {
            continue;
          }

          const score = Number(item.score);

          if (!Number.isFinite(score)) continue;

          scoreMap.set(itemId, {
            score: Math.max(0, Math.min(100, Math.round(score))),
            reason: String(item.reason || "")
          });
        }

        if (scoreMap.size > 0) {
          rankedItems = fallbackItems.map(item => {
            const ai = scoreMap.get(item.id);

            return {
              ...item,
              aiRelevanceScore: ai ? ai.score : null,
              relevanceScore: (() => {
                const nlqBlend = computeNlqScore((typeof query !== "undefined" ? query : (typeof q !== "undefined" ? q : "")), {
                  holding: item.holding,
                  summary: item.summary,
                  statutes: item.statutes,
                  fullText: item.fullText
                });
                if (!ai) return item.relevanceScore + nlqBlend * 0.5;
                return Math.round(ai.score * 0.7 + (ai.score + nlqBlend) * 0.3);
              })(),
              aiReason: ai ? ai.reason : "",
              rankingMethod: ai ? "ai" : "fallback"
            };
          });

          rankingMethod = "ai";

          if (scoreMap.size < fallbackItems.length) {
            warnings.push("일부 판례는 AI 평가 결과가 없어 기존 점수를 사용했습니다.");
          }

        } else {
          warnings.push("AI 관련성 평가 결과가 유효하지 않아 기존 점수를 사용했습니다.");
        }

      } catch (err) {
        warnings.push(`AI 관련성 평가 실패, 기존 점수 사용: ${err.message}`);
        console.error("AI relevance evaluation fallback:", err.message);
      }
    } else {
      warnings.push("Gemini API를 사용할 수 없어 기존 점수 계산을 사용했습니다.");
    }

    // 6단계: 관련성 → 정보 충실도 → 대법원 → 최신순
    rankedItems.sort((a, b) => {
      if (b.relevanceScore !== a.relevanceScore) {
        return b.relevanceScore - a.relevanceScore;
      }

      if (b.informationScore !== a.informationScore) {
        return b.informationScore - a.informationScore;
      }

      const supremeA = String(a.court || "").includes("대법원") ? 1 : 0;
      const supremeB = String(b.court || "").includes("대법원") ? 1 : 0;

      if (supremeB !== supremeA) return supremeB - supremeA;

      return String(b.date || "").localeCompare(String(a.date || ""));
    });

    return res.json({
      originalQuery: rawQuery,
      intentSummary: String(plan.intentSummary || ""),
      queries,
      law: String(plan.law || ""),
      searchType,
      totalCnt: mergedItems.length,
      page: searchPage,
      items: rankedItems,
      warnings,
      analysisMethod,
      rankingMethod
    });

  } catch (err) {
    console.error("AI smart-search error:", err);

    return res.status(500).json({
      error: err.message || "AI 판례 검색 중 오류가 발생했습니다."
    });
  }
});
// 관리자 캐시 현황 및 목록 조회
app.get("/api/admin/cache", requireAdmin, (req, res) => {
  try {
    const type = String(req.query.type || "").trim();
    const q = String(req.query.q || "").trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    const allowedTypes = ["summary", "explain", "related"];

    if (type && !allowedTypes.includes(type)) {
      return res.status(400).json({
        success: false,
        error: "올바르지 않은 캐시 종류입니다."
      });
    }

    const counts = db.prepare(`
      SELECT cache_type, COUNT(*) AS count
      FROM ai_cache
      GROUP BY cache_type
    `).all();

    const conditions = [];
    const params = [];

    if (type) {
      conditions.push("cache_type = ?");
      params.push(type);
    }

    if (q) {
      conditions.push("instr(cache_key, ?) > 0");
      params.push(q);
    }

    const where = conditions.length
      ? "WHERE " + conditions.join(" AND ")
      : "";

    const total = db.prepare(`
      SELECT COUNT(*) AS count
      FROM ai_cache ${where}
    `).get(...params).count;

    const items = db.prepare(`
      SELECT
        cache_type,
        cache_key,
        length(content) AS content_length,
        updated_at
      FROM ai_cache
      ${where}
      ORDER BY updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    const dbPath = path.join(dataDir, "panryeon-cache.db");
    const dbSize = fs.existsSync(dbPath)
      ? fs.statSync(dbPath).size
      : 0;

    return res.json({
      success: true,
      counts,
      total,
      limit,
      offset,
      dbSizeBytes: dbSize,
      items
    });

  } catch (err) {
    console.error("캐시 현황 조회 오류:", err);
    return res.status(500).json({
      success: false,
      error: "캐시 현황 조회 중 오류가 발생했습니다."
    });
  }
});

// 캐시 개별 삭제
app.delete("/api/admin/cache/:type/:key", requireAdmin, (req, res) => {
  try {
    const { type } = req.params;
    const key = String(req.params.key || "");

    const cacheMaps = {
      summary: precedentSummaryCache,
      explain: precedentExplainCache,
      related: relatedCache
    };

    if (!cacheMaps[type] || !key) {
      return res.status(400).json({
        success: false,
        error: "캐시 종류 또는 키가 올바르지 않습니다."
      });
    }

    const result = db.prepare(`
      DELETE FROM ai_cache
      WHERE cache_type = ? AND cache_key = ?
    `).run(type, key);

    cacheMaps[type].delete(key);

    return res.json({
      success: true,
      deleted: Number(result.changes)
    });

  } catch (err) {
    console.error("캐시 개별 삭제 오류:", err);
    return res.status(500).json({
      success: false,
      error: "캐시 삭제 중 오류가 발생했습니다."
    });
  }
});

// 전체 캐시 삭제
app.delete("/api/admin/cache", requireAdmin, (req, res) => {
  try {
    if (req.body?.confirm !== "DELETE_ALL_CACHE") {
      return res.status(400).json({
        success: false,
        error: "전체 삭제 확인값이 일치하지 않습니다."
      });
    }

    const result = db.prepare("DELETE FROM ai_cache").run();

    precedentSummaryCache.clear();
    precedentExplainCache.clear();
    relatedCache.clear();

    return res.json({
      success: true,
      deleted: Number(result.changes)
    });

  } catch (err) {
    console.error("전체 캐시 삭제 오류:", err);
    return res.status(500).json({
      success: false,
      error: "전체 캐시 삭제 중 오류가 발생했습니다."
    });
  }
});

// 자연어 질문 핵심어 추출 및 유사도 재정렬
const NLQ_SYNONYM_MAP = {
  "이혼": ["재산분할", "위자료", "혼인파탄", "친권", "양육권", "가사소송", "혼인취소"],
  "면접교섭": ["면접교섭권", "비양육자", "자녀양육", "양육비", "자녀방문", "가사비송"],
  "양육권": ["친권자", "자녀복리", "양육비", "양육자지정"],
  "임대차": ["보증금", "전세", "월세", "계약갱신", "명도", "주택임대차", "상가임대차"],
  "해고": ["부당해고", "근로기준법", "징계", "해고사유", "구제신청"],
  "손해배상": ["불법행위", "인과관계", "위자료", "과실상계", "배상책임"],
  "사기": ["기망행위", "편취", "착오", "취소", "사기죄"]
};

function extractNlqTerms(rawQuery) {
  const cleaned = String(rawQuery || "")
    .replace(/[?!.,~"'()\[\]{}]/g, " ")
    .replace(/(하려고|하려는데|어떻게|이루어져|궁금해|궁금하다|알려줘|해주세요|가능해|인가요|됩니까|있나요|이란|무엇)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const rawTokens = cleaned.split(" ").map(t => t.trim()).filter(t => t.length >= 2);
  const baseTokens = Array.from(new Set(rawTokens));
  const expanded = new Set(baseTokens);

  for (const tok of baseTokens) {
    for (const [key, syns] of Object.entries(NLQ_SYNONYM_MAP)) {
      if (tok.includes(key) || key.includes(tok)) {
        expanded.add(key);
        syns.forEach(s => expanded.add(s));
      }
    }
  }
  return { baseTokens, expandedTokens: Array.from(expanded) };
}

function computeNlqScore(rawQuery, fields = {}) {
  const { baseTokens, expandedTokens } = extractNlqTerms(rawQuery);
  if (!baseTokens.length && !expandedTokens.length) return 0;

  const holding = String(fields.holding || "").toLowerCase();
  const summary = String(fields.summary || "").toLowerCase();
  const statutes = String(fields.statutes || "").toLowerCase();
  const fullText = String(fields.fullText || "").toLowerCase();
  const hay = `${holding} ${summary} ${statutes} ${fullText}`;

  let score = 0;
  let matchedBase = 0;

  for (const t of baseTokens) {
    const tl = t.toLowerCase();
    let hit = false;
    if (holding.includes(tl)) { score += 14; hit = true; }
    if (summary.includes(tl)) { score += 10; hit = true; }
    if (statutes.includes(tl)) { score += 8; hit = true; }
    if (fullText.includes(tl)) { score += 4; hit = true; }
    if (hit) matchedBase++;
  }

  for (const e of expandedTokens) {
    const el = e.toLowerCase();
    if (!baseTokens.includes(e) && hay.includes(el)) score += 3;
  }

  // 핵심 쟁점이 2개 이상 함께 걸리면 가산
  if (matchedBase >= 2) score += matchedBase * 6;
  // 핵심어가 하나도 안 걸리면 감점해 쌩뚱맞은 판례를 뒤로 밀기
  if (matchedBase === 0) score -= 25;

  return Math.max(-30, Math.min(45, score));
}
function rankPrecedentsBySimilarity(items, rawQuery, options = {}) {
  const minScore = typeof options.minScore === "number" ? options.minScore : 1;
  const { baseTokens, expandedTokens } = extractNlqTerms(rawQuery);
  if (!Array.isArray(items) || (!baseTokens.length && !expandedTokens.length)) {
    return items || [];
  }

  const scored = items.map(item => {
    const title = String(item.caseName || item.title || "");
    const summary = String(item.summary || item.holding || item.content || "");
    const hay = `${title} ${summary}`.toLowerCase();

    let score = 0;
    for (const t of baseTokens) {
      const tl = t.toLowerCase();
      if (title.toLowerCase().includes(tl)) score += 5;
      if (hay.includes(tl)) score += 2.5;
    }
    for (const e of expandedTokens) {
      const el = e.toLowerCase();
      if (!baseTokens.includes(e) && hay.includes(el)) score += 1;
    }
    return { item, score };
  });

  const filtered = scored.filter(x => x.score >= minScore);
  const pool = filtered.length ? filtered : scored;
  pool.sort((a, b) => b.score - a.score);
  return pool.map(x => x.item);
}
app.listen(PORT, () => {
  console.log(`panryeon-on listening on http://localhost:${PORT}`);
});