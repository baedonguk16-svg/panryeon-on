
    const QUICK_QUERIES = [
      "손해배상",
      "대여금 반환",
      "채무불이행",
      "임대차보증금",
      "부동산 명도",
      "사기죄",
      "횡령죄",
      "명예훼손",
      "부당해고",
      "임금체불",
      "이혼 재산분할",
      "상속 유류분"
    ];

    let currentPage = 1;
    // SEARCH_CONTROL_PATCH_V3
    let searchRequestId = 0;
    let aiSearchRunning = false;
    let currentDetail = null;

    // AI 검색 페이지 관리
    let aiRankedItems = [];
    let aiResultsActive = false;
    const AI_PAGE_SIZE = 10;

    async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 12000) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
      } catch (err) {
        if (err?.name === "AbortError") throw new Error(`응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`);
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    function buildDateRange() {
      const direct = document.getElementById("prncYd").value.trim();
      if (direct) return direct;
      const from = document.getElementById("dateFrom").value.replaceAll("-", "");
      const to = document.getElementById("dateTo").value.replaceAll("-", "");
      if (from && to) return `${from}~${to}`;
      if (from) return `${from}~20991231`;
      if (to) return `19000101~${to}`;
      return "";
    }

    function extractCaseNumbers(text) {
      if (!text) return [];
      const matches = text.match(/\d{2,4}[가-힣]{1,4}\d+/g) || [];
      return [...new Set(matches)];
    }

    function extractStatutes(text) {
      if (!text) return [];
      const matches = text.match(/[가-힣A-Za-z]+법\s*제?\d+조(?:의\d+)?/g) || [];
      return [...new Set(matches.map((s) => s.trim()))].slice(0, 10);
    }

    function renderQuickQueries() {
      const wrap = document.getElementById("quickQueries");
      const input = document.getElementById("query");
      if (!wrap || !input) return;
      wrap.innerHTML = "";

      QUICK_QUERIES.forEach((term) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "quick-chip";
        btn.textContent = term;
        btn.addEventListener("click", () => {
          wrap.querySelectorAll(".quick-chip").forEach((el) => el.classList.remove("is-active"));
          btn.classList.add("is-active");
          input.value = term;
          runSearch(1);
        });
        wrap.appendChild(btn);
      });
    }

    async function runSearch(page = 1) {
      aiResultsActive = false;
      aiRankedItems = [];
      currentPage = page;
      const requestId = ++searchRequestId;
      aiSearchRunning = false;
      document.getElementById('aiSearchBtn').disabled = false;
      const params = new URLSearchParams({
        query: document.getElementById("query").value.trim(),
        search: document.getElementById("search").value,
        org: document.getElementById("org").value,
        curt: document.getElementById("curt").value.trim(),
        JO: document.getElementById("JO").value.trim(),
        prncYd: buildDateRange(),
        sort: document.getElementById("sort").value,
        display: "20",
        page: String(currentPage),
      });

      const searchBtn = document.getElementById("searchBtn");
      searchBtn.disabled = true;
      document.getElementById("status").textContent = "조회 중...";

      try {
        const data = await fetchJsonWithTimeout(`/api/prec/search?${params.toString()}`);
        if (requestId !== searchRequestId) return;
        const items = Array.isArray(data.items) ? data.items : [];
        const totalCnt = items.length === 0 ? 0 : Number(data.totalCnt ?? items.length);

        document.getElementById("status").textContent = `총 ${totalCnt.toLocaleString()}건`;
        document.getElementById("pageInfo").textContent = `${Number(data.page || currentPage)} 페이지`;

        const listEl = document.getElementById("list");
        listEl.innerHTML = "";
        if (!items.length) {
          listEl.innerHTML = `<div class="meta">검색 결과가 없습니다.</div>`;
          return;
        }
        for (const item of items) {
          const div = document.createElement("div");
          div.className = "item" + (currentDetail?.id === item.id ? " active" : "");
          div.innerHTML = `
            <div><strong>${escapeHtml(item.title || "(제목 없음)")}</strong></div>
            <div class="meta">${escapeHtml(item.caseNo || "")} · ${escapeHtml(item.court || "")} · ${escapeHtml(item.date || "")}</div>
          `;
          div.addEventListener("click", () => loadDetail(item.id));
          listEl.appendChild(div);
        }
      } catch (err) {
        if (requestId !== searchRequestId) return;
        document.getElementById("status").textContent = `조회 실패: ${err.message}`;
      } finally {
        if (requestId === searchRequestId) searchBtn.disabled = false;
      }
    }


    function renderAiPage() {
    const listEl = document.getElementById("list");
    const pageInfo = document.getElementById("pageInfo");

    const total = aiRankedItems.length;
    const totalPages = Math.max(1, Math.ceil(total / AI_PAGE_SIZE));

    currentPage = Math.min(Math.max(1, currentPage), totalPages);

    const start = (currentPage - 1) * AI_PAGE_SIZE;
    const pageItems = aiRankedItems.slice(start, start + AI_PAGE_SIZE);

    pageInfo.textContent = currentPage + " / " + totalPages + " 페이지";

    listEl.innerHTML = "";

    for (const item of pageItems) {
        const div = document.createElement("div");
        div.className = "item" + (currentDetail?.id === item.id ? " active" : "");

        const a = item.analysis;
        const score = a ? Number(a.relevanceScore || 0) : null;

        let html = '<div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">';
        html += '<strong>' + escapeHtml(item.title || "(제목 없음)") + '</strong>';

        if (score !== null) {
            html += '<span style="flex-shrink:0;background:#ccfbf1;color:#115e59;padding:3px 7px;border-radius:12px;font-size:11px;font-weight:700;">관련성 ' + score + '점</span>';
        } else {
            html += '<span style="flex-shrink:0;background:#f1f5f9;color:#64748b;padding:3px 7px;border-radius:12px;font-size:11px;">분석 미완료</span>';
        }

        html += '</div>';
        html += '<div class="meta">' +
            escapeHtml(item.caseNo || "") + ' · ' +
            escapeHtml(item.court || "") + ' · ' +
            escapeHtml(item.date || "") +
            '</div>';

        if (a?.relevanceReason) {
            html += '<div style="margin-top:8px;font-size:12px;line-height:1.6;color:#334155;">' +
                escapeHtml(a.relevanceReason) + '</div>';
        }

        if (Array.isArray(a?.keyIssues) && a.keyIssues.length) {
            html += '<div style="margin-top:6px;font-size:11px;color:#0f766e;">핵심 쟁점: ' +
                escapeHtml(a.keyIssues.join(" · ")) + '</div>';
        }

        div.innerHTML = html;
        div.addEventListener("click", () => loadDetail(item.id));
        listEl.appendChild(div);
    }

    document.getElementById("prevBtn").disabled = currentPage <= 1;
    document.getElementById("nextBtn").disabled = currentPage >= totalPages;
}

async function runAiSearch() {
      if (aiSearchRunning) return;
      aiSearchRunning = true;
      const requestId = ++searchRequestId;
      const query = document.getElementById("query").value.trim();
      const aiBtn = document.getElementById("aiSearchBtn");
      const status = document.getElementById("status");
      const aiBar = document.getElementById("aiSearchBar");
      const aiStatus = document.getElementById("aiSearchStatus");
      const listEl = document.getElementById("list");

      if (!query) {
        alert("\uac80\uc0c9\ud560 \uc0c1\ud669\uc774\ub098 \ubc95\ub960 \uc9c8\ubb38\uc744 \uc785\ub825\ud574 \uc8fc\uc138\uc694.");
        return;
      }

      aiBtn.disabled = true;
      document.getElementById("searchBtn").disabled = true;
      aiBar.style.display = "flex";
      aiStatus.textContent = "\u0041\u0049\uac00 \uc9c8\ubb38\uc744 \ubd84\uc11d\ud558\uace0 \uc2e4\uc81c \ud310\ub840\ub97c \uac80\uc0c9\ud558\uace0 \uc788\uc2b5\ub2c8\ub2e4.";
      status.textContent = "\u0041\u0049 \ud310\ub840 \uac80\uc0c9 \uc9c4\ud589 \uc911...";
      listEl.innerHTML = '<div class="meta">\uc9c8\ubb38 \ubd84\uc11d \ubc0f \ud310\ub840 \uac80\uc0c9 \uc911\uc785\ub2c8\ub2e4. \uc7a0\uc2dc \uae30\ub2e4\ub824 \uc8fc\uc138\uc694.</div>';

      try {
        const searchData = await fetchJsonWithTimeout(
          "/api/prec/smart-search",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: query,
              search: "2",
              display: "10",
              page: "1",
              sort: document.getElementById("sort").value,
              laborOnly: "0"
            })
          },
          120000
        );
        if (requestId !== searchRequestId) return;

        const items = Array.isArray(searchData.items) ? searchData.items : [];

        if (!items.length) {
          status.textContent = "\uac80\uc0c9 \uacb0\uacfc\uac00 \uc5c6\uc2b5\ub2c8\ub2e4.";
          aiStatus.textContent = "\uad00\ub828 \ud310\ub840\ub97c \ucc3e\uc9c0 \ubabb\ud588\uc2b5\ub2c8\ub2e4.";
          listEl.innerHTML = '<div class="meta">\uac80\uc0c9 \uacb0\uacfc\uac00 \uc5c6\uc2b5\ub2c8\ub2e4.</div>';
          return;
        }

        aiStatus.textContent = items.length + "\uac74\uc758 \ud310\ub840\ub97c \ucc3e\uc558\uc2b5\ub2c8\ub2e4. AI\uac00 \uad00\ub828\uc131\uc744 \ubd84\uc11d\ud558\uace0 \uc788\uc2b5\ub2c8\ub2e4.";

        let analyses = [];

        try {
          const analysisData = await fetchJsonWithTimeout(
            "/api/prec/analyze-results",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                query: query,
                items: items.slice(0, 10).map(item => ({
                  id: String(item.id || ""),
                  title: item.title || "",
                  caseNo: item.caseNo || "",
                  court: item.court || "",
                  date: item.date || ""
                }))
              })
            },
            150000
          );
          if (requestId !== searchRequestId) return;

          const payload = Array.isArray(analysisData)
            ? (analysisData.find(x => Array.isArray(x.analyses)) || analysisData[0] || {})
            : analysisData;

          analyses = Array.isArray(payload.analyses)
            ? payload.analyses
            : Array.isArray(payload.results)
              ? payload.results
              : [];

        } catch (analysisError) {
          if (requestId !== searchRequestId) return;
          console.error("AI relevance analysis failed:", analysisError);
          aiStatus.textContent = "\uad00\ub828\uc131 \ubd84\uc11d\uc5d0 \uc2e4\ud328\ud558\uc5ec \uac80\uc0c9 \uacb0\uacfc\ub97c \uae30\ubcf8 \uc21c\uc11c\ub85c \ud45c\uc2dc\ud569\ub2c8\ub2e4.";
        }

        const analysisMap = new Map(
          analyses.map(a => [String(a.id), a])
        );

        const rankedItems = items.map((item, index) => ({
          ...item,
          originalIndex: index,
          analysis: analysisMap.get(String(item.id))
        }));

        rankedItems.sort((a, b) => {
          const scoreA = Number(a.analysis?.relevanceScore ?? -1);
          const scoreB = Number(b.analysis?.relevanceScore ?? -1);
          if (scoreA !== scoreB) return scoreB - scoreA;
          return a.originalIndex - b.originalIndex;
        });

        currentPage = 1;
        aiRankedItems = rankedItems;
        aiResultsActive = true;

        status.textContent = "총 " + items.length + "건 검색 · " + analyses.length + "건 AI 분석 완료";

        if (analyses.length) {
          aiStatus.textContent = "AI 관련성 분석 완료 · 관련성이 높은 판례순으로 표시합니다.";
        } else {
          aiStatus.textContent = "AI 분석 없이 검색 결과를 표시합니다.";
        }

        renderAiPage();
      } catch (err) {
        if (requestId !== searchRequestId) return;
        console.error("AI search failed:", err);
        status.textContent = "AI \uac80\uc0c9 \uc2e4\ud328: " + err.message;
        aiStatus.textContent = "\uac80\uc0c9 \uc911 \uc624\ub958\uac00 \ubc1c\uc0dd\ud588\uc2b5\ub2c8\ub2e4.";
        listEl.innerHTML = '<div class="meta">AI \uac80\uc0c9\uc5d0 \uc2e4\ud328\ud588\uc2b5\ub2c8\ub2e4. \uc7a0\uc2dc \ud6c4 \ub2e4\uc2dc \uc2dc\ub3c4\ud574 \uc8fc\uc138\uc694.</div>';
      } finally {
        if (requestId === searchRequestId) {
          aiSearchRunning = false;
          aiBtn.disabled = false;
          document.getElementById('searchBtn').disabled = false;
        }
      }
    }

    function renderAiComparison(analysis) {
      if (!analysis) return "";

      if (analysis.status === "failed") {
        return `
          <section class="ai-comparison">
            <h3>AI 판례 비교 분석</h3>
            <p>AI 분석에 실패했습니다. 검색 결과와 판례 전문은 정상적으로 확인할 수 있습니다.</p>
          </section>
        `;
      }

      const factAvailable = analysis.factAssessmentAvailable === true;

      const hasScore =
        typeof analysis.relevanceScore === "number" &&
        Number.isFinite(analysis.relevanceScore);

      const score = hasScore
        ? Math.max(0, Math.min(100, Math.round(analysis.relevanceScore)))
        : null;

      const breakdown = analysis.scoreBreakdown &&
        typeof analysis.scoreBreakdown === "object"
        ? analysis.scoreBreakdown
        : null;

      const scoreItems = [
        { key: "factSimilarity", label: "사실관계 유사성", max: 35 },
        { key: "issueMatch", label: "법률 쟁점 일치도", max: 35 },
        { key: "lawRelevance", label: "법률 관련성", max: 20 },
        { key: "practicalUse", label: "실무 활용성", max: 10 }
      ];

      const scoreHtml = scoreItems.map(item => {
        const rawValue = breakdown?.[item.key];

        const value =
          typeof rawValue === "number" && Number.isFinite(rawValue)
            ? Math.max(0, Math.min(item.max, rawValue))
            : null;

        const unavailable =
          item.key === "factSimilarity" && !factAvailable;

        const width = value === null ? 0 : (value / item.max) * 100;

        return `
          <div class="ai-score-item">
            <div class="ai-score-item-head">
              <strong>${item.label}</strong>
              <span>${unavailable ? "평가 불가" : value === null ? "미제공" : value + " / " + item.max + "점"}</span>
            </div>
            <div class="ai-score-track">
              <div class="ai-score-fill" style="width:${width}%"></div>
            </div>
          </div>
        `;
      }).join("");

      const renderTextSection = (title, value) => {
        if (!value) return "";

        return `
          <div class="ai-analysis-section">
            <h4>${title}</h4>
            <p>${escapeHtml(value)}</p>
          </div>
        `;
      };

      const renderListSection = (title, values) => {
        if (!Array.isArray(values) || !values.length) return "";

        return `
          <div class="ai-analysis-section">
            <h4>${title}</h4>
            <ul>
              ${values.map(value => `<li>${escapeHtml(value)}</li>`).join("")}
            </ul>
          </div>
        `;
      };

      const assessmentNotice = factAvailable
        ? "사용자 입력에 구체적인 사실관계가 포함되어 있어 사실관계 비교를 수행했습니다."
        : "입력된 내용만으로는 구체적인 사실관계를 비교하기 어렵습니다. 사실관계 유사성은 평가하지 않았으며, 종합 관련성 점수도 산정하지 않았습니다.";

      return `
        <section class="ai-comparison">
          <h3>AI 판례 비교 분석</h3>

          <div class="ai-analysis-notice">
            <strong>분석 범위: ${escapeHtml(analysis.assessmentScope || "법률 쟁점 중심 분석")}</strong>
            <p>${assessmentNotice}</p>
          </div>

          ${renderTextSection("비교 기준", analysis.comparisonBasis || "사용자 입력 내용과 검색된 판례")}

          <div class="ai-score-summary">
            <div>
              <div class="ai-score-label">종합 관련성 점수</div>
              <div class="ai-score-number">${score === null ? "미산정" : score + "점"}</div>
            </div>
            <div class="ai-score-label">${score === null ? "사실관계 평가 불가" : "총 100점 기준"}</div>
          </div>

          <div class="ai-score-grid">
            ${scoreHtml}
          </div>

          ${renderListSection("사용자 입력에서 확인된 사실", analysis.userFacts)}
          ${renderListSection("판례 원문에서 확인된 사실", analysis.precedentFacts)}
          ${renderListSection("분석 근거 및 한계", analysis.evidenceNotes)}

          ${renderTextSection("관련성 판단 이유", analysis.relevanceReason)}
          ${renderTextSection("사실관계 유사성", analysis.factSimilarity)}
          ${renderTextSection("법률 쟁점 일치도", analysis.issueMatch)}
          ${renderTextSection("법원의 핵심 판단 논리", analysis.courtReasoning)}
          ${renderListSection("핵심 쟁점", analysis.keyIssues)}

          ${factAvailable ? renderListSection("주요 유사점", analysis.similarities) : ""}
          ${factAvailable ? renderListSection("주요 차이점", analysis.differences) : ""}

          ${renderListSection("실무적 시사점", analysis.practicalImplications)}
          ${renderListSection("판례 적용상 주의사항", analysis.applicationCautions)}

          <div class="ai-analysis-notice">
            본 분석은 AI가 제공된 검색어와 판례 정보를 바탕으로 생성한 참고 자료입니다.
            관련성 점수는 참고 지표이며, 개별 사건에 대한 법원의 판단이나 판례의 직접 적용 가능성을 확정하는 법률적 판단이 아닙니다.
            실제 사건에 적용할 때에는 구체적인 사실관계와 관련 법령을 추가로 검토해야 합니다.
          </div>
        </section>
      `;
    }

    async function loadDetail(id, refresh = false) {
      if (!id) return;
      document.getElementById("detailMeta").textContent = "본문 불러오는 중...";
      try {
        const d = await fetchJsonWithTimeout(`/api/prec/detail?id=${encodeURIComponent(id)}${refresh ? "&refresh=1" : ""}`);
        currentDetail = d;
        document.getElementById("detailTitle").textContent = d.title || "제목 없음";
        document.getElementById("detailMeta").textContent =
          `${d.caseNo || ""} | ${d.court || ""} | 선고일 ${d.date || ""} | ${d.judgmentType || ""}`;
        document.getElementById("cacheBadge").textContent = d.cached ? "DB 캐시 HIT" : "DRF 신규 조회";
        document.getElementById("explainBtn").disabled = false;
        document.getElementById("refreshBtn").disabled = false;
        document.getElementById("aiBox").style.display = "none";
        document.getElementById("aiBox").textContent = "";

        renderRefCases(d.refCases);
        renderRefStatutes(d.refStatutes);

        const selectedItem = aiRankedItems.find(item => String(item.id) === String(id));
        const analysis = selectedItem?.analysis;

        document.getElementById("detailBlocks").innerHTML = `
          ${renderAiComparison(analysis)}
          <h4>판시사항</h4><pre>${escapeHtml(d.holding || "-")}</pre>
          <h4>판결요지</h4><pre>${escapeHtml(d.summary || "-")}</pre>
          <h4>참조조문</h4><pre>${escapeHtml(d.refStatutes || "-")}</pre>
          <h4>참조판례</h4><pre>${escapeHtml(d.refCases || "-")}</pre>
          <h4>판례 전문</h4><pre>${escapeHtml(d.fullText || "-")}</pre>
        `;
      } catch (err) {
        document.getElementById("detailMeta").textContent = `본문 조회 실패: ${err.message}`;
      }
    }

    function renderRefCases(text) {
      const box = document.getElementById("refCaseLinks");
      const caseNos = extractCaseNumbers(text);
      if (!caseNos.length) {
        box.innerHTML = `<span class="meta">추출된 사건번호 없음</span>`;
        return;
      }
      box.innerHTML = "";
      for (const caseNo of caseNos) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ref-btn";
        btn.textContent = caseNo;
        btn.addEventListener("click", () => jumpToRefCase(caseNo));
        box.appendChild(btn);
      }
    }

    async function jumpToRefCase(caseNo) {
      const notice = document.getElementById("navNotice");
      notice.textContent = `참조판례 ${caseNo} 이동 중...`;
      try {
        const data = await fetchJsonWithTimeout(`/api/prec/resolve-case?nb=${encodeURIComponent(caseNo)}`);
        notice.textContent = `이동 완료: ${data.caseNo}`;
        await loadDetail(data.id);
      } catch {
        notice.textContent = `${caseNo} 직접 이동 실패 → 키워드 검색 전환`;
        document.getElementById("query").value = caseNo;
        document.getElementById("search").value = "3";
        runSearch(1);
      }
    }

    function renderRefStatutes(text) {
      const box = document.getElementById("refStatuteLinks");
      const statutes = extractStatutes(text);
      if (!statutes.length) {
        box.innerHTML = `<span class="meta">추출된 조문 없음</span>`;
        return;
      }
      box.innerHTML = "";
      for (const st of statutes) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ref-btn";
        btn.textContent = st;
        btn.addEventListener("click", () => {
          const lawName = st.split(/\s+/)[0];
          document.getElementById("JO").value = lawName;
          document.getElementById("query").value = st;
          document.getElementById("search").value = "2";
          runSearch(1);
        });
        box.appendChild(btn);
      }
    }

    function escapeHtml(str) {
      return String(str ?? "").replace(/[&<>"']/g, (m) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
      }[m]));
    }

    document.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.preset;
        const today = new Date();
        const yearAgo = new Date(today);
        yearAgo.setFullYear(today.getFullYear() - 1);
        const fmt = (d) => d.toISOString().slice(0, 10);

        if (p === "supreme-1y") {
          document.getElementById("org").value = "400201";
          document.getElementById("dateFrom").value = fmt(yearAgo);
          document.getElementById("dateTo").value = fmt(today);
          document.getElementById("prncYd").value = "";
        } else if (p === "civil-body") {
          document.getElementById("JO").value = "민법";
          document.getElementById("search").value = "2";
        } else if (p === "lower-court") {
          document.getElementById("org").value = "400202";
        }
        if (document.getElementById("query").value.trim()) runSearch(1);
      });
    });

    
    document.getElementById("aiSearchBtn").addEventListener("click", runAiSearch);

document.getElementById("searchForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runSearch(1);
    });
    document.getElementById("prevBtn").addEventListener("click", () => {
      if (aiResultsActive) {
        if (currentPage > 1) {
          currentPage--;
          renderAiPage();
        }
      } else if (currentPage > 1) {
        runSearch(currentPage - 1);
      }
    });
    document.getElementById("nextBtn").addEventListener("click", () => {
      if (aiResultsActive) {
        const totalPages = Math.ceil(aiRankedItems.length / AI_PAGE_SIZE);
        if (currentPage < totalPages) {
          currentPage++;
          renderAiPage();
        }
      } else {
        runSearch(currentPage + 1);
      }
    });
    document.getElementById("refreshBtn").addEventListener("click", () => {
      if (currentDetail) loadDetail(currentDetail.id, true);
    });
    document.getElementById("explainBtn").addEventListener("click", async () => {

  if (!currentDetail) return;

  const aiBox = document.getElementById("aiBox");
  const explainBtn = document.getElementById("explainBtn");

  aiBox.style.display = "block";

  aiBox.innerHTML = `
    <div class="ai-loading">
      <strong>AI가 판례를 분석하고 있습니다.</strong>
      <br><br>
      사건의 배경과 법률 쟁점을 검토하고 있습니다.
      <br>
      잠시만 기다려 주세요.
    </div>
  `;

  explainBtn.disabled = true;

  try {

    const data = await fetchJsonWithTimeout(
      "/api/prec/explain",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          id: currentDetail.id,
          detail: currentDetail
        })
      },
      60000
    );

    const e = data.explanation;

    const sections = [
      { number: "01", title: "사건 개요", content: e.caseOverview },
      { number: "02", title: "핵심 쟁점", content: e.issues },
      { number: "03", title: "법원의 판단", content: e.courtDecision },
      { number: "04", title: "실무적 시사점", content: e.implications }
    ];

    aiBox.innerHTML = `
      <div class="ai-header">
        <h3>AI 판례 해설</h3>
        <span class="ai-label">
          ${data.cached ? "AI 캐시" : "AI 분석 완료"}
        </span>
      </div>

      ${sections.map(section => `
        <div class="ai-section">
          <div class="ai-section-title">
            <span class="ai-number">${section.number}</span>
            <h4>${section.title}</h4>
          </div>

          ${section.content
            .split(/\n+/)
            .filter(p => p.trim())
            .map(p => `
              <p class="ai-paragraph">${escapeHtml(p.trim())}</p>
            `)
            .join("")}
        </div>
      `).join("")}

      <div class="meta" style="margin-top:12px;line-height:1.7;">
        ※ 본 해설은 AI가 판결문을 바탕으로 생성한 참고자료입니다.
        정확한 법률 판단을 위해 판결문 원문을 확인하시기 바랍니다.
      </div>
    `;

  } catch (err) {

    aiBox.innerHTML = `
      <div class="ai-error">
        <strong>AI 해설을 생성하지 못했습니다.</strong>
        <br><br>
        ${escapeHtml(err.message)}
        <br><br>
        잠시 후 다시 시도해 주세요.
      </div>
    `;

  } finally {
    explainBtn.disabled = false;
  }

});

    renderQuickQueries();
  
    (function () {
      const MEMO_KEY = "panryeon_on_labor_memo_v1";
      const readMemos = () => { try { return JSON.parse(localStorage.getItem(MEMO_KEY) || "{}"); } catch { return {}; } };
      const writeMemos = (m) => { try { localStorage.setItem(MEMO_KEY, JSON.stringify(m)); } catch {} };

      const memoInput = document.getElementById("laborMemoInput");
      const printBtn = document.getElementById("printBriefBtn");

      if (memoInput) {
        memoInput.addEventListener("input", () => {
          const d = (typeof currentDetail !== "undefined" && currentDetail) || window.currentDetail;
          if (!d?.id) return;
          const m = readMemos();
          m[String(d.id)] = memoInput.value;
          writeMemos(m);
        });
      }

      if (typeof loadDetail === "function" && !loadDetail.__memoWrapped) {
        const origLoad = loadDetail;
        loadDetail = async function (id, refresh = false) {
          await origLoad(id, refresh);
          const d = (typeof currentDetail !== "undefined" && currentDetail) || window.currentDetail;
          if (printBtn) printBtn.disabled = !d?.id;
          if (memoInput && d?.id) {
            memoInput.value = readMemos()[String(d.id)] || "";
          }
        };
        loadDetail.__memoWrapped = true;
      }

      function syncPrintSheet() {
        const d = (typeof currentDetail !== "undefined" && currentDetail) || window.currentDetail || {};
        const aiText = (document.getElementById("aiBox")?.textContent || d.aiCommentary || d.explanation || "-").trim();
        document.getElementById("pbsTitle").textContent = d.title || "제목 없음";
        document.getElementById("pbsMeta").textContent =
          "판례ON · 통합 법률 에디션 | 판례 브리핑 | " +
          [d.caseNo, d.court, d.date ? "선고일 " + d.date : "", d.judgmentType].filter(Boolean).join(" | ");
        document.getElementById("pbsMemo").textContent = (memoInput?.value || "").trim() || "-";
        document.getElementById("pbsAiCommentary").textContent = aiText || "-";
        document.getElementById("pbsHolding").textContent = d.holding || "-";
        document.getElementById("pbsSummary").textContent = d.summary || "-";
        document.getElementById("pbsStatutes").textContent = d.refStatutes || "-";
        document.getElementById("pbsCases").textContent = d.refCases || "-";
      }

      if (printBtn) {
        printBtn.addEventListener("click", () => {
          syncPrintSheet();
          window.print();
        });
      }
      window.addEventListener("beforeprint", syncPrintSheet);
    })();
  