/**
 * ST Memory Lite — 轻量剧情档案
 * 滚动总结成一份结构化档案，按聊天存 metadata，生成前注入。
 * 总结走单独配置的便宜模型；未配置时绝不使用当前聊天模型。
 */

export const EXT_ID = 'st-memory-lite';
const META_KEY = 'st_memory_lite';
const HIDE_MARKER = '__st_memory_lite_hidden';
export const HEADINGS = ['【当前剧情】', '【关键事件链】', '【人物关系】', '【内心状态】', '【心理变化及原因】', '【未决事项】'];
export const DIGEST_HEADINGS = ['【世界规则】', '【势力与地点】', '【人物设定】', '【剧情钩子】', '【矛盾与重复】'];
export const GUIDANCE_HEADINGS = ['【接下来往哪走】', '【不能怎么写】', '【突出什么】'];
export const GUIDANCE_KEY = EXT_ID + '_guidance';

export const DEFAULT_SETTINGS = {
    apiBase: '', apiKey: '', model: '',
    autoEnabled: true, interval: 10,
    injectEnabled: true, injectDepth: 2,
    hideEnabled: false, hideKeepRecent: 12,
    guidanceDepth: 1,
};

/* ---------------- 纯逻辑（可单测） ---------------- */

/** 清洗消息正文：剥推理标签、生图等标签、HTML 噪音。 */
export function cleanText(raw) {
    let t = String(raw ?? '');
    t = t.replace(/<(think|analysis|reasoning|thinking)[\s\S]*?<\/\1>/gi, ' ');
    t = t.replace(/<(think|analysis|reasoning|thinking)>[\s\S]*$/gi, ' ');
    t = t.replace(/\[(image|voice|video)\][\s\S]*?\[\/\1\]/gi, ' ');
    t = t.replace(/\[(image|voice|video)[^\]]*\]/gi, ' ');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n');
    t = t.replace(/<[^>]+>/g, ' ');
    t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    return t.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 标题齐全且顺序正确才算合格。 */
export function validateHeadings(text, headings) {
    const t = String(text ?? '');
    let pos = -1;
    for (const h of headings) {
        const i = t.indexOf(h, pos + 1);
        if (i < 0) return { ok: false, missing: h };
        pos = i;
    }
    return { ok: true };
}

/** 六个标题齐全且顺序正确才算合格档案。 */
export const validateArchive = (text) => validateHeadings(text, HEADINGS);
export const validateDigest = (text) => validateHeadings(text, DIGEST_HEADINGS);
export const validateGuidance = (text) => validateHeadings(text, GUIDANCE_HEADINGS);

/** 去掉模型可能带的代码围栏和首个标题前废话。 */
export function normalizeHeaded(text, headings) {
    let t = String(text ?? '').trim();
    t = t.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
    const i = t.indexOf(headings[0]);
    if (i > 0) t = t.slice(i).trim();
    return t;
}

export const normalizeArchive = (text) => normalizeHeaded(text, HEADINGS);

/** FNV-1a 指纹，用于检测已总结楼层被编辑/删除。 */
export function fingerprint(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36) + ':' + s.length;
}

const isCountable = (m) => Boolean(m) && !(m.is_system && !m.extra?.[HIDE_MARKER]);

/**
 * 选取增量楼层：summarizedUpTo 之后的可计数消息，最多 maxCount 条、maxChars 字。
 * 返回 { indices, text, lastIndex }，text 已标发言人并清洗。
 */
export function selectIncremental(chat, summarizedUpTo, { maxCount = 60, maxChars = 30000 } = {}) {
    const indices = [];
    const lines = [];
    let chars = 0;
    for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) {
        const m = chat[i];
        if (!isCountable(m)) continue;
        const body = cleanText(m.mes);
        if (!body) { indices.push(i); continue; }
        if (indices.length >= maxCount || (chars + body.length > maxChars && lines.length)) break;
        indices.push(i);
        chars += body.length;
        lines.push(`${m.is_user ? '用户' : (m.name || '角色')}：${body}`);
    }
    return { indices, text: lines.join('\n\n'), lastIndex: indices.length ? indices[indices.length - 1] : summarizedUpTo };
}

/** 距上次总结还有多少条可计数消息。 */
export function pendingCount(chat, summarizedUpTo) {
    let n = 0;
    for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) if (isCountable(chat[i])) n++;
    return n;
}

/**
 * 找第一个与已存指纹不符的已总结楼层；无变动返回 -1。
 * fingerprints[i] 是第 i 楼总结时的指纹（未总结/系统楼为 null）。
 */
export function findHistoryChange(chat, summarizedUpTo, fingerprints) {
    if (!Array.isArray(fingerprints)) return -1;
    for (let i = 0; i <= summarizedUpTo; i++) {
        const fp = fingerprints[i];
        if (!fp) continue;
        if (i >= (chat?.length || 0) || fingerprint(chat[i]?.mes) !== fp) return i;
    }
    return -1;
}

/** 提要喂给总结模型时截断，避免挤占新对话。 */
export function truncateForPrompt(text, maxChars = 3000) {
    const t = String(text ?? '').trim();
    return t.length > maxChars ? t.slice(0, maxChars) + '\n（提要过长，已截断）' : t;
}

export function buildPrompt(oldArchive, newText, worldDigest = '') {
    return [
        '你是一个剧情档案维护员。下面给你一份旧档案和一段新对话，请把新对话合并进档案，输出更新后的完整档案。',
        '',
        '硬性规则：',
        '1. 只输出档案正文，不要解释、不要代码围栏。',
        '2. 必须按顺序使用这六个标题，一字不差：' + HEADINGS.join(' '),
        '3. 没变化的段落原样保留，只改动有变化的部分。',
        '4. 总长控制在约1500字以内；过时细节删掉，只留对后续剧情有用的。',
        '5. 不许脑补：内心状态只记对话中有依据的，没有依据写「未明示」。区分主观认知（某人以为）与客观事实（实际发生），不要混为一谈。',
        '6. 【内心状态】记主角的情绪、目标、以及他对其他人的看法；配角只记关系和一句话状态。',
        '7. 【心理变化及原因】记心理从什么变成什么，并写明是哪件事触发的。',
        '8. 【未决事项】记伏笔、秘密、误会、未兑现的承诺。',
        '',
        '旧档案：',
        oldArchive?.trim() ? oldArchive.trim() : '（空，这是第一次总结）',
        ...(worldDigest?.trim() ? [
            '',
            '世界书提要（仅作设定参考，帮助人名与规则不写错；提要里写的是设定，不代表已发生，不要把未发生的事写进档案）：',
            truncateForPrompt(worldDigest),
        ] : []),
        '',
        '新对话：',
        newText,
    ].join('\n');
}

/* ---------------- 世界书解析 / 剧情指导（纯逻辑） ---------------- */

/**
 * 把一本世界书的条目拼成待解析文本块数组。
 * entries 可以是 ST 的 {uid: entry} 对象，也可以是数组。
 * 跳过禁用条目和空内容；保留标题、关键词、常驻标记供模型理解触发方式。
 */
export function formatWorldEntries(bookName, entries) {
    const list = Array.isArray(entries) ? entries : Object.values(entries || {});
    const blocks = [];
    for (const e of list) {
        if (!e || e.disable) continue;
        const content = String(e.content ?? '').trim();
        if (!content) continue;
        const title = String(e.comment || e.name || '').trim();
        const keys = [...(Array.isArray(e.key) ? e.key : []), ...(Array.isArray(e.keysecondary) ? e.keysecondary : [])]
            .map((k) => String(k).trim()).filter(Boolean);
        const head = [`[世界书《${bookName}》条目${title ? '：' + title : ''}]`];
        if (e.constant) head.push('（常驻条目）');
        if (keys.length) head.push('触发词：' + keys.join('、'));
        blocks.push(head.join(' ') + '\n' + content);
    }
    return blocks;
}

/** 把文本块打包成不超过 maxChars 的分块；单块超长则硬切。 */
export function chunkBlocks(blocks, maxChars = 12000) {
    const chunks = [];
    let cur = '';
    const flush = () => { if (cur) { chunks.push(cur); cur = ''; } };
    for (const block of blocks || []) {
        let b = String(block ?? '');
        while (b.length > maxChars) {
            flush();
            chunks.push(b.slice(0, maxChars));
            b = b.slice(maxChars);
        }
        if (!b) continue;
        if (cur && cur.length + 2 + b.length > maxChars) flush();
        cur = cur ? cur + '\n\n' + b : b;
    }
    flush();
    return chunks;
}

export function buildDigestPrompt(chunkText, { merge = false } = {}) {
    return [
        merge
            ? '下面是同一批世界书分段解析出的多份提要，请合并成一份完整提要，去掉重复，保留全部关键设定。'
            : '你是一个世界书整理员。下面是世界书条目原文，请提炼成结构化提要。',
        '',
        '硬性规则：',
        '1. 只输出提要正文，不要解释、不要代码围栏。',
        '2. 必须按顺序使用这五个标题，一字不差：' + DIGEST_HEADINGS.join(' '),
        '3. 只整理原文已有的设定，不许编造新设定；某栏原文没有就写「无」。',
        '4. 【矛盾与重复】指出条目之间互相冲突或重复的内容，没有就写「未发现」。',
        '5. 【剧情钩子】只记原文埋下的伏笔、未解之谜、可展开的冲突点。',
        '6. 总长控制在约2000字以内，条目式短句。',
        '',
        merge ? '分段提要：' : '世界书条目：',
        chunkText,
    ].join('\n');
}

export function buildGuidancePrompt(worldDigest, archive) {
    return [
        '你是一个剧情副驾驶。依据世界书提要和当前剧情档案，给下一段剧情写一份简短指导。',
        '',
        '硬性规则：',
        '1. 只输出指导正文，不要解释、不要代码围栏。',
        '2. 必须按顺序使用这三个标题，一字不差：' + GUIDANCE_HEADINGS.join(' '),
        '3. 【接下来往哪走】结合未决事项和剧情钩子给 1-3 个方向，不要写具体台词，不要替用户做决定。',
        '4. 【不能怎么写】列违背世界规则或人物设定的红线。',
        '5. 【突出什么】指出下一段最该强调的情绪、关系或悬念。',
        '6. 这是方向建议不是剧本：不得要求剧情无视用户接下来输入的内容。总长约400字以内。',
        '',
        '世界书提要：',
        truncateForPrompt(worldDigest, 4000) || '（无）',
        '',
        '当前剧情档案：',
        archive?.trim() ? archive.trim() : '（档案为空，剧情刚开始）',
    ].join('\n');
}

/** 指导注入文本：软建议，用户输入优先，防塌房。 */
export function buildGuidanceInjection(guidance) {
    const g = String(guidance ?? '').trim();
    if (!g) return '';
    return '以下是剧情指导（方向建议，不是剧本）：请自然地朝这个方向推进，但用户最新输入优先；'
        + '若用户意图与指导冲突，一律以用户为准，不得违背或纠正用户。\n' + g;
}

export function normalizeApiBase(base) {
    return String(base ?? '').trim().replace(/\/+$/, '');
}

export function extractContent(json) {
    const c = json?.choices?.[0]?.message?.content;
    return typeof c === 'string' ? c : '';
}

export function parseModels(json) {
    const arr = Array.isArray(json?.data) ? json.data : [];
    return arr.map((m) => m?.id).filter((id) => typeof id === 'string' && id).sort();
}

/* ---------------- 失败冷却 / 积压续跑决策（纯逻辑） ---------------- */

/** 自动总结失败后的冷却时长：冷却期内不再自动重试，手动总结不受限。 */
export const FAIL_COOLDOWN_MS = 5 * 60 * 1000;

/** 积压续跑只允许在本次总结成功时触发；失败时进度未推进，续跑必然无限重试。 */
export function shouldContinueBacklog(success, pending, interval) {
    return success === true && pending >= Math.max(1, Number(interval) || 10);
}

/** failedAt 为最近一次失败时间戳；冷却期内自动总结直接跳过。 */
export function isInCooldown(failedAt, now = Date.now(), cooldownMs = FAIL_COOLDOWN_MS) {
    return Boolean(failedAt) && now - failedAt < cooldownMs;
}

/** 模型请求超时：60 秒无响应就报错，不让用户对着「正在总结」干等。 */
export const MODEL_TIMEOUT_MS = 60000;

/**
 * 把 API 错误翻译成人话。error 可带 code: 'timeout' | 'network' | 'http'，
 * http 时带 status/detail；也认原生 TypeError（Failed to fetch 等）。
 */
export function describeApiError(error, timeoutMs = MODEL_TIMEOUT_MS) {
    const msg = String(error?.message || error || '未知错误');
    if (error?.code === 'timeout' || /timeout|timed out/i.test(msg)) {
        const sec = Math.round((error?.timeoutMs || timeoutMs) / 1000);
        return `等待模型超过${sec}秒无响应，可能是网络不通或模型太慢`;
    }
    const status = error?.status || Number(msg.match(/HTTP\s+(\d{3})/)?.[1]) || 0;
    if (error?.code === 'http' || status) {
        const detail = String(error?.detail || msg.replace(/^HTTP\s+\d{3}[：:]?\s*/, '')).trim().slice(0, 200);
        return `API 返回 HTTP ${status || '?'}${detail ? '：' + detail : ''}`;
    }
    if (error?.code === 'network' || error?.name === 'TypeError'
        || /failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
        return `连不上 API 地址（${msg.slice(0, 120)}）：请检查 API 地址是否填对、网络/VPN 是否能通、服务是否允许浏览器跨域（CORS）`;
    }
    return msg;
}

/** 运行中状态文本：阶段 + 已等待秒数，让用户看得出到底在没在跑。 */
export function formatStageText(stage, startedAt, now = Date.now()) {
    if (!stage) return '';
    const sec = Math.max(0, Math.floor((now - (startedAt || now)) / 1000));
    return `${stage}… 已等待 ${sec} 秒`;
}

export function formatClock(at) {
    const d = new Date(at);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 上次失败常驻状态行（toast 可能被错过）：直到下次成功才清除。 */
export function formatLastFailure(failure) {
    if (!failure?.message) return '';
    return `上次${failure.label || '操作'}失败（${formatClock(failure.at)}）：${failure.message}`;
}

/* ---------------- ST 宿主接触面 ---------------- */

const getContext = () => { try { return globalThis.SillyTavern?.getContext?.() || null; } catch { return null; } };
const toast = (type, msg) => {
    const t = globalThis.toastr;
    if (t?.[type]) t[type](msg, '剧情档案'); else console.log('[st-memory-lite]', msg);
};

let settings = { ...DEFAULT_SETTINGS };
let summarizing = false;
let parsingWorld = false;
let generatingGuidance = false;
let warnedNoConfig = false;
let warnedHistory = false;
let lastSummaryFailAt = 0;
let summarizeCtrl = null;
let parseCtrl = null;
let guidanceCtrl = null;
const failToastAt = new Map();
/** 运行中任务 kind -> {stage, startedAt}，总结/解析/指导/测试分别显示。 */
const activities = new Map();
let statusTimer = null;
let lastFailure = null; // {kind, label, message, at}

function ensureStatusTimer() {
    if (statusTimer || !activities.size) return;
    statusTimer = setInterval(() => {
        // 面板关闭或任务全结束就停表，不泄漏定时器
        if (!activities.size || !$('#stml_dialog')?.open) { stopStatusTimer(); return; }
        updateStatusLine();
    }, 1000);
}
function stopStatusTimer() {
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
}
function setActivity(kind, stage) {
    const prev = activities.get(kind);
    activities.set(kind, { stage, startedAt: prev?.startedAt || Date.now() });
    ensureStatusTimer();
    renderPanel();
}
function clearActivity(kind) {
    activities.delete(kind);
    if (!activities.size) stopStatusTimer();
    renderPanel();
}
function noteFailure(kind, label, message) {
    lastFailure = { kind, label, message, at: Date.now() };
    renderPanel();
}
function clearFailure(kind) {
    if (lastFailure?.kind === kind) lastFailure = null;
}

/** 同类失败提示冷却期内只报一次，防刷屏。 */
function failToast(key, type, msg) {
    const now = Date.now();
    if (isInCooldown(failToastAt.get(key), now)) return;
    failToastAt.set(key, now);
    toast(type, msg);
}

const isAbortError = (e, ctrl) => Boolean(ctrl?.signal?.aborted) || e?.name === 'AbortError';

function loadSettings() {
    const ctx = getContext();
    const saved = ctx?.extensionSettings?.[EXT_ID];
    if (saved && typeof saved === 'object') settings = { ...DEFAULT_SETTINGS, ...saved };
    else {
        try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(EXT_ID) || '{}') }; } catch { /* 默认值 */ }
    }
    if (ctx?.extensionSettings) ctx.extensionSettings[EXT_ID] = settings;
    return settings;
}

function saveSettings() {
    const ctx = getContext();
    if (ctx?.extensionSettings) {
        ctx.extensionSettings[EXT_ID] = settings;
        ctx.saveSettingsDebounced?.();
    } else {
        try { localStorage.setItem(EXT_ID, JSON.stringify(settings)); } catch { /* 忽略 */ }
    }
}

/** 当前聊天的档案状态；新聊天天然空白。 */
function getState() {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return null;
    const s = ctx.chatMetadata[META_KEY];
    if (!s || typeof s !== 'object') {
        ctx.chatMetadata[META_KEY] = { archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0 };
    }
    const st = ctx.chatMetadata[META_KEY];
    if (!Array.isArray(st.fingerprints)) st.fingerprints = [];
    // 世界书选择/提要/指导同样按聊天存：不同故事用不同世界书，删聊天一起删
    if (!Array.isArray(st.worldBooks)) st.worldBooks = [];
    if (typeof st.worldDigest !== 'string') st.worldDigest = '';
    if (typeof st.guidance !== 'string') st.guidance = '';
    if (typeof st.guidanceEnabled !== 'boolean') st.guidanceEnabled = false; // 默认关，解析完手动开
    return st;
}

async function saveState() {
    const ctx = getContext();
    try {
        if (typeof ctx?.saveMetadata === 'function') await ctx.saveMetadata();
        else await ctx?.saveChat?.();
    } catch (e) { console.warn('[st-memory-lite] 保存档案失败', e); }
}

function refreshInjection() {
    const ctx = getContext();
    if (typeof ctx?.setExtensionPrompt !== 'function') return;
    const st = getState();
    const archive = settings.injectEnabled ? (st?.archive || '').trim() : '';
    const text = archive
        ? '以下是本故事的剧情档案（此前剧情的总结），请据此保持人物、关系与心理状态连贯；与最近原文冲突时以原文为准。\n' + archive
        : '';
    // position 1 = IN_CHAT 按深度插入，role 0 = SYSTEM
    ctx.setExtensionPrompt(EXT_ID, text, 1, Math.max(0, Math.min(50, Number(settings.injectDepth) || 0)), false, 0);
    const guidance = st?.guidanceEnabled ? buildGuidanceInjection(st.guidance) : '';
    ctx.setExtensionPrompt(GUIDANCE_KEY, guidance, 1, Math.max(0, Math.min(50, Number(settings.guidanceDepth) || 0)), false, 0);
}

/* ---------------- 总结 API ---------------- */

const apiReady = () => Boolean(normalizeApiBase(settings.apiBase) && settings.model?.trim());

async function apiFetch(path, options = {}) {
    const base = normalizeApiBase(settings.apiBase);
    const ctrl = new AbortController();
    const timeoutMs = options.timeout || MODEL_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    // 外部取消信号（面板「停止」按钮）与超时信号合并
    const external = options.signal;
    const onExternalAbort = () => ctrl.abort();
    if (external) {
        if (external.aborted) ctrl.abort();
        else external.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
        const res = await fetch(base + path, {
            ...options,
            signal: ctrl.signal,
            headers: {
                'Content-Type': 'application/json',
                ...(settings.apiKey?.trim() ? { Authorization: `Bearer ${settings.apiKey.trim()}` } : {}),
                ...(options.headers || {}),
            },
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.code = 'http'; err.status = res.status;
            err.detail = String(json?.error?.message || text || '').slice(0, 200);
            throw err;
        }
        return json;
    } catch (e) {
        if (timedOut && !external?.aborted) {
            const err = new Error('timeout');
            err.code = 'timeout'; err.timeoutMs = timeoutMs;
            throw err;
        }
        if (e?.code === 'http' || external?.aborted || e?.name === 'AbortError') throw e;
        if (e?.name === 'TypeError' || /failed to fetch|networkerror|load failed/i.test(String(e?.message || e))) {
            const err = new Error(String(e?.message || e));
            err.code = 'network';
            throw err;
        }
        throw e;
    } finally {
        clearTimeout(timer);
        external?.removeEventListener?.('abort', onExternalAbort);
    }
}

async function callModel(prompt, headings, maxTokens = 2500, signal) {
    const json = await apiFetch('/chat/completions', {
        method: 'POST',
        signal,
        body: JSON.stringify({
            model: settings.model.trim(),
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
            max_tokens: maxTokens,
        }),
    });
    return normalizeHeaded(extractContent(json), headings);
}

/** 调模型并轻校验标题，缺失带纠正提示重试一次；仍不合格抛错，调用方保留旧值。 */
async function callChecked(prompt, headings, label, maxTokens, signal, onRetry) {
    let result = await callModel(prompt, headings, maxTokens, signal);
    if (!validateHeadings(result, headings).ok) {
        onRetry?.();
        result = await callModel(prompt
            + `\n\n注意：上次输出缺少必需标题。这次必须完整输出全部标题段落：${headings.join(' ')}`, headings, maxTokens, signal);
    }
    const check = validateHeadings(result, headings);
    if (!check.ok) throw new Error(`${label}缺少标题 ${check.missing}，已保留原有内容`);
    return result;
}

/* ---------------- 隐藏已总结楼层 ---------------- */

function syncDomHidden(index, hidden) {
    document.querySelector(`.mes[mesid="${index}"]`)?.setAttribute('is_system', String(hidden));
}

function applyHide() {
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return;
    const keepFrom = chat.length - Math.max(0, Number(settings.hideKeepRecent) || 0);
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const shouldHide = settings.hideEnabled && i <= st.summarizedUpTo && i < keepFrom && !m.is_system;
        const ours = m.extra?.[HIDE_MARKER] === true;
        if (shouldHide) {
            m.is_system = true;
            m.extra = { ...(m.extra || {}), [HIDE_MARKER]: true };
            syncDomHidden(i, true);
        } else if (ours && (!settings.hideEnabled || i > st.summarizedUpTo || i >= keepFrom)) {
            m.is_system = false;
            delete m.extra[HIDE_MARKER];
            syncDomHidden(i, false);
        }
    }
}

/* ---------------- 总结主流程 ---------------- */

async function summarize({ manual = false } = {}) {
    if (summarizing) { if (manual) toast('info', '正在总结中，稍等'); return false; }
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return false;
    if (!apiReady()) {
        if (manual || !warnedNoConfig) toast('warning', '还没配置总结模型：打开剧情档案面板填 API 地址和模型（不会使用当前聊天模型）');
        warnedNoConfig = true;
        return false;
    }
    const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
    if (changedAt >= 0) {
        if (manual || !warnedHistory) toast('warning', `检测到第 ${changedAt + 1} 楼起历史有变动，请在面板里重置进度后重新总结`);
        warnedHistory = true;
        renderPanel();
        return false;
    }
    const chunk = selectIncremental(chat, st.summarizedUpTo);
    if (!chunk.text) { if (manual) toast('info', '没有新楼层需要总结'); return false; }

    summarizing = true;
    summarizeCtrl = new AbortController();
    const ctrl = summarizeCtrl;
    setActivity('summarize', '等待总结模型返回');
    const chatRef = chat;
    const metaRef = ctx.chatMetadata;
    let success = false;
    try {
        const result = await callChecked(buildPrompt(st.archive, chunk.text, st.worldDigest), HEADINGS, '总结结果', undefined, ctrl.signal,
            () => setActivity('summarize', '总结结果缺标题，重新等待模型返回'));
        // 总结期间切了聊天就丢弃，避免写进别的故事
        if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
        st.archive = result;
        st.summarizedUpTo = chunk.lastIndex;
        for (let i = 0; i <= chunk.lastIndex; i++) {
            st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
        }
        st.updatedAt = Date.now();
        warnedHistory = false;
        setActivity('summarize', '保存档案中');
        await saveState();
        refreshInjection();
        applyHide();
        toast('success', `档案已更新，总结到第 ${chunk.lastIndex + 1} 楼`);
        success = true;
        clearFailure('summarize');
        lastSummaryFailAt = 0;
        failToastAt.delete('summarize');
        // 指导开关开且有提要时顺带刷新指导；失败不阻塞总结，保留旧指导
        if (st.guidanceEnabled && st.worldDigest.trim() && !ctrl.signal.aborted) {
            await generateGuidance({ quiet: true, ctrl }).catch(() => { /* generateGuidance 内部已提示 */ });
        }
        return true;
    } catch (e) {
        // 失败/取消都进入冷却：绝不自动续跑，冷却期内自动总结跳过，手动不受限
        lastSummaryFailAt = Date.now();
        if (isAbortError(e, ctrl)) {
            noteFailure('summarize', '总结', '已取消，档案和进度未改动');
            toast('info', '总结已取消，档案和进度未改动');
        } else {
            const msg = describeApiError(e);
            noteFailure('summarize', '总结', msg);
            failToast('summarize', 'error', '总结失败，进度未推进，5 分钟内不再自动重试（可手动点「立即总结」）：' + msg);
        }
        return false;
    } finally {
        summarizing = false;
        if (summarizeCtrl === ctrl) summarizeCtrl = null;
        clearActivity('summarize');
        // 积压续跑只在本次成功时触发；失败时进度未推进，续跑必然无限重试
        const pending = pendingCount(getContext()?.chat || [], getState()?.summarizedUpTo ?? -1);
        if (settings.autoEnabled && shouldContinueBacklog(success, pending, settings.interval)) {
            setTimeout(() => summarize(), 500);
        }
    }
}

function maybeAutoSummarize() {
    if (!settings.autoEnabled || summarizing) return;
    if (isInCooldown(lastSummaryFailAt)) return; // 失败冷却中，自动总结跳过
    const st = getState();
    const chat = getContext()?.chat;
    if (!st || !Array.isArray(chat)) return;
    if (pendingCount(chat, st.summarizedUpTo) >= Math.max(1, Number(settings.interval) || 10)) summarize();
}

/* ---------------- 世界书读取 / 解析 / 指导 ---------------- */

/**
 * 列出酒馆已有世界书名。优先 getContext().getWorldInfoNames()（ST 1.18+），
 * 其次 context 上的数组字段，最后读世界书下拉框 DOM；都取不到返回空数组，面板允许手动输入。
 */
async function listWorldBookNames() {
    const ctx = getContext();
    try {
        if (typeof ctx?.getWorldInfoNames === 'function') {
            const names = await ctx.getWorldInfoNames();
            if (Array.isArray(names) && names.length) return names.map(String);
        }
    } catch { /* 走兜底 */ }
    for (const key of ['worldNames', 'world_names']) {
        if (Array.isArray(ctx?.[key]) && ctx[key].length) return ctx[key].map(String);
    }
    const names = new Set();
    document.querySelectorAll('#world_editor_select option, #world_info option').forEach((opt) => {
        const text = opt.textContent?.trim();
        if (text && !['None', '— None —', '无'].includes(text)) names.add(text);
    });
    return [...names];
}

/** 读一本世界书的条目。优先 getContext().loadWorldInfo(name)，兜底走 ST 后端接口。 */
async function loadWorldBookEntries(name) {
    const ctx = getContext();
    if (typeof ctx?.loadWorldInfo === 'function') {
        const data = await ctx.loadWorldInfo(name);
        if (data?.entries) return data.entries;
    }
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' };
    const res = await fetch('/api/worldinfo/get', {
        method: 'POST', headers, body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`读取世界书《${name}》失败：HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.entries) throw new Error(`世界书《${name}》不存在或没有条目`);
    return data.entries;
}

async function parseWorldBooks() {
    if (parsingWorld) { toast('info', '正在解析世界书，稍等'); return false; }
    const st = getState();
    if (!st) return false;
    if (!apiReady()) { noteFailure('parse', '解析', '还没配置总结模型：先填 API 地址和模型'); toast('warning', '还没配置总结模型：先填 API 地址和模型（解析也用便宜模型，不用主模型）'); return false; }
    if (!st.worldBooks.length) { noteFailure('parse', '解析', '还没勾选世界书'); toast('warning', '先勾选至少一本世界书'); return false; }
    parsingWorld = true;
    parseCtrl = new AbortController();
    const ctrl = parseCtrl;
    setActivity('parse', '读取世界书');
    const metaRef = getContext()?.chatMetadata;
    try {
        const blocks = [];
        for (let i = 0; i < st.worldBooks.length; i++) {
            const name = st.worldBooks[i];
            if (ctrl.signal.aborted) throw new DOMException('已取消', 'AbortError');
            setActivity('parse', `读取世界书《${name}》（${i + 1}/${st.worldBooks.length}）`);
            blocks.push(...formatWorldEntries(name, await loadWorldBookEntries(name)));
        }
        if (!blocks.length) throw new Error('所选世界书没有可用条目（可能全被禁用或内容为空）');
        const chunks = chunkBlocks(blocks);
        const partials = [];
        for (let i = 0; i < chunks.length; i++) {
            setActivity('parse', `解析第 ${i + 1}/${chunks.length} 块，等待模型返回`);
            partials.push(await callChecked(buildDigestPrompt(chunks[i]), DIGEST_HEADINGS, '提要', 3000, ctrl.signal,
                () => setActivity('parse', `第 ${i + 1}/${chunks.length} 块结果缺标题，重新等待模型返回`)));
        }
        if (partials.length > 1) setActivity('parse', '合并提要，等待模型返回');
        const digest = partials.length === 1
            ? partials[0]
            : await callChecked(buildDigestPrompt(partials.join('\n\n---\n\n'), { merge: true }), DIGEST_HEADINGS, '合并提要', 3000, ctrl.signal,
                () => setActivity('parse', '合并结果缺标题，重新等待模型返回'));
        if (getContext()?.chatMetadata !== metaRef) return false; // 解析期间切了聊天，丢弃
        st.worldDigest = digest;
        setActivity('parse', '保存提要中');
        await saveState();
        clearFailure('parse');
        failToastAt.delete('parse');
        toast('success', `世界书提要已生成（${st.worldBooks.length} 本、${blocks.length} 条有效条目）`);
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            noteFailure('parse', '解析', '已取消，提要未改动');
            toast('info', '世界书解析已取消，提要未改动');
        } else {
            const msg = describeApiError(e);
            noteFailure('parse', '解析', msg);
            failToast('parse', 'error', '解析世界书失败，已保留原提要，不会自动重试：' + msg);
        }
        return false;
    } finally {
        parsingWorld = false;
        if (parseCtrl === ctrl) parseCtrl = null;
        clearActivity('parse');
    }
}

async function generateGuidance({ quiet = false, ctrl: externalCtrl = null } = {}) {
    if (generatingGuidance) { if (!quiet) toast('info', '正在生成指导，稍等'); return false; }
    const st = getState();
    if (!st) return false;
    if (!apiReady()) { if (!quiet) { noteFailure('guidance', '生成指导', '还没配置总结模型'); toast('warning', '还没配置总结模型'); } return false; }
    if (!st.worldDigest.trim()) { if (!quiet) { noteFailure('guidance', '生成指导', '还没有世界书提要，先解析世界书'); toast('warning', '先解析世界书生成提要，指导要依据提要'); } return false; }
    generatingGuidance = true;
    const ctrl = externalCtrl || new AbortController();
    guidanceCtrl = ctrl;
    const actKind = externalCtrl ? 'summarize' : 'guidance';
    setActivity(actKind, '生成剧情指导，等待模型返回');
    const metaRef = getContext()?.chatMetadata;
    try {
        const guidance = await callChecked(buildGuidancePrompt(st.worldDigest, st.archive), GUIDANCE_HEADINGS, '剧情指导', 1200, ctrl.signal,
            () => setActivity(actKind, '指导结果缺标题，重新等待模型返回'));
        if (getContext()?.chatMetadata !== metaRef) return false;
        st.guidance = guidance; // 新指导替换旧的，旧指导自动过期
        setActivity(actKind, '保存指导中');
        await saveState();
        refreshInjection();
        clearFailure('guidance');
        failToastAt.delete('guidance');
        if (!quiet) toast('success', '剧情指导已生成');
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            noteFailure('guidance', '生成指导', '已取消，旧指导未改动');
            toast('info', '剧情指导生成已取消，旧指导未改动');
        } else {
            const msg = describeApiError(e);
            noteFailure('guidance', '生成指导', msg);
            failToast('guidance', 'warning', '生成剧情指导失败，已保留旧指导，不会自动重试：' + msg);
        }
        return false;
    } finally {
        generatingGuidance = false;
        if (guidanceCtrl === ctrl) guidanceCtrl = null;
        if (!externalCtrl) clearActivity('guidance'); else renderPanel();
    }
}

/* ---------------- 面板 ---------------- */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function panelHtml() {
    return `
    <dialog id="stml_dialog"><div id="stml_panel">
      <div class="stml_head"><b>轻量剧情档案</b><button id="stml_close" type="button">✕</button></div>
      <div id="stml_status" class="stml_status"></div>
      <div id="stml_history_warn" class="stml_warn" hidden>
        检测到已总结楼层被编辑或删除，档案可能与原文对不上。
        <button id="stml_reset_progress" type="button">从变动点前重新总结</button>
      </div>
      <textarea id="stml_archive" rows="14" placeholder="档案是空的。配置好总结模型后，聊满间隔楼层会自动总结，也可以点「立即总结」。"></textarea>
      <div class="stml_row">
        <button id="stml_summarize" type="button">立即总结</button>
        <button id="stml_save_archive" type="button">保存档案修改</button>
        <button id="stml_export" type="button">导出</button>
        <button id="stml_import_btn" type="button">导入</button>
        <input id="stml_import" type="file" accept=".txt,text/plain" hidden>
        <button id="stml_clear" type="button" class="stml_danger">清空本聊天档案</button>
      </div>
      <fieldset><legend>总结模型（单独配置，不用主模型额度）</legend>
        <label>API 地址<input id="stml_api_base" type="text" placeholder="https://example.com/v1"></label>
        <label>API Key<input id="stml_api_key" type="password" autocomplete="off"></label>
        <label>模型<input id="stml_model" type="text" list="stml_models" placeholder="便宜小模型即可"><datalist id="stml_models"></datalist></label>
        <div class="stml_row">
          <button id="stml_fetch_models" type="button">获取模型列表</button>
          <button id="stml_test" type="button">测试连接</button>
        </div>
      </fieldset>
      <fieldset><legend>世界书与剧情指导</legend>
        <div class="stml_hint">勾选要喂给本插件的世界书（按本聊天存，不影响酒馆自己的世界书触发）。</div>
        <div id="stml_world_list" class="stml_world_list">正在读取世界书列表…</div>
        <div class="stml_row">
          <input id="stml_world_manual" type="text" placeholder="列表里没有？手动输入世界书名">
          <button id="stml_world_add" type="button">添加</button>
          <button id="stml_world_refresh" type="button">刷新列表</button>
        </div>
        <div class="stml_row">
          <button id="stml_parse_world" type="button">解析世界书</button>
        </div>
        <label>世界书提要<textarea id="stml_digest" rows="8" placeholder="解析后提要会出现在这里，可手动修改。"></textarea></label>
        <div class="stml_row">
          <button id="stml_save_digest" type="button">保存提要修改</button>
          <button id="stml_clear_digest" type="button" class="stml_danger">清空提要</button>
        </div>
        <label class="stml_check"><input id="stml_guidance_on" type="checkbox">启用剧情指导注入（软建议，你的输入优先；默认关）</label>
        <label>剧情指导<textarea id="stml_guidance" rows="5" placeholder="每次总结后自动刷新，也可手动生成；可编辑，删除后不再注入。"></textarea></label>
        <div class="stml_row">
          <button id="stml_gen_guidance" type="button">生成指导</button>
          <button id="stml_save_guidance" type="button">保存指导修改</button>
          <button id="stml_delete_guidance" type="button" class="stml_danger">删除指导</button>
        </div>
      </fieldset>
      <fieldset><legend>设置</legend>
        <label class="stml_check"><input id="stml_auto" type="checkbox">自动总结</label>
        <label>每几楼总结一次<input id="stml_interval" type="number" min="1" max="200"></label>
        <label class="stml_check"><input id="stml_inject" type="checkbox">注入档案到上下文</label>
        <label>注入深度<input id="stml_depth" type="number" min="0" max="50"></label>
        <label class="stml_check"><input id="stml_hide" type="checkbox">隐藏已总结的旧楼层（省 token）</label>
        <label>保留最近几楼原文<input id="stml_keep" type="number" min="0" max="200"></label>
        <label>剧情指导注入深度<input id="stml_guidance_depth" type="number" min="0" max="50"></label>
      </fieldset>
    </div></dialog>`;
}

/** 状态行：运行中任务（阶段+秒数）优先，其次上次失败，最后常规进度。 */
function statusText() {
    const st = getState();
    const chat = getContext()?.chat || [];
    const pending = st ? pendingCount(chat, st.summarizedUpTo) : 0;
    const lines = [...activities.values()].map((a) => formatStageText(a.stage, a.startedAt));
    if (!lines.length && lastFailure) lines.push(formatLastFailure(lastFailure));
    lines.push(`已总结到第 ${(st?.summarizedUpTo ?? -1) + 1} 楼 · 待总结 ${pending} 楼 · 距下次自动总结还差 ${Math.max(0, settings.interval - pending)} 楼${apiReady() ? '' : ' · 未配置总结模型'}`);
    return lines.join('\n');
}

/** 每秒只刷状态行，不整面板重渲染。 */
function updateStatusLine() {
    const el = $('#stml_status');
    if (el) el.textContent = statusText();
}

function renderPanel() {
    const panel = $('#stml_panel');
    if (!panel) return;
    const st = getState();
    const chat = getContext()?.chat || [];
    const changedAt = st ? findHistoryChange(chat, st.summarizedUpTo, st.fingerprints) : -1;
    updateStatusLine();
    $('#stml_history_warn').hidden = changedAt < 0;
    const ta = $('#stml_archive');
    if (document.activeElement !== ta) ta.value = st?.archive || '';
    const sumBtn = $('#stml_summarize');
    if (sumBtn) sumBtn.textContent = summarizing ? '停止总结' : '立即总结';
    const digestTa = $('#stml_digest');
    if (digestTa && document.activeElement !== digestTa) digestTa.value = st?.worldDigest || '';
    const guidanceTa = $('#stml_guidance');
    if (guidanceTa && document.activeElement !== guidanceTa) guidanceTa.value = st?.guidance || '';
    const guidanceOn = $('#stml_guidance_on');
    if (guidanceOn) guidanceOn.checked = Boolean(st?.guidanceEnabled);
    const parseBtn = $('#stml_parse_world');
    if (parseBtn) parseBtn.textContent = parsingWorld ? '停止解析' : '解析世界书';
    const genBtn = $('#stml_gen_guidance');
    if (genBtn) genBtn.textContent = generatingGuidance ? '停止生成' : '生成指导';
}

/** 渲染世界书多选列表；已选但不在酒馆列表里的（手动添加）也显示。 */
async function renderWorldList() {
    const box = $('#stml_world_list');
    if (!box) return;
    const st = getState();
    const selected = new Set(st?.worldBooks || []);
    const names = await listWorldBookNames().catch(() => []);
    const all = [...new Set([...names, ...selected])];
    if (!all.length) {
        box.innerHTML = '<span class="stml_hint">没读到酒馆的世界书列表（版本较旧？），请在下面手动输入世界书名添加。</span>';
        return;
    }
    box.innerHTML = all.map((name) => `
        <label class="stml_check stml_world_item">
          <input type="checkbox" data-world="${esc(name)}" ${selected.has(name) ? 'checked' : ''}>${esc(name)}
        </label>`).join('');
    box.querySelectorAll('input[data-world]').forEach((input) => {
        input.addEventListener('change', async () => {
            const state = getState();
            if (!state) return;
            const name = input.dataset.world;
            state.worldBooks = input.checked
                ? [...new Set([...state.worldBooks, name])]
                : state.worldBooks.filter((n) => n !== name);
            await saveState();
        });
    });
}

function fillSettingsForm() {
    $('#stml_api_base').value = settings.apiBase;
    $('#stml_api_key').value = settings.apiKey;
    $('#stml_model').value = settings.model;
    $('#stml_auto').checked = settings.autoEnabled;
    $('#stml_interval').value = settings.interval;
    $('#stml_inject').checked = settings.injectEnabled;
    $('#stml_depth').value = settings.injectDepth;
    $('#stml_hide').checked = settings.hideEnabled;
    $('#stml_keep').value = settings.hideKeepRecent;
    $('#stml_guidance_depth').value = settings.guidanceDepth;
}

function bindPanel() {
    const dlg = $('#stml_dialog');
    $('#stml_close').onclick = () => dlg.close();
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', stopStatusTimer); // 面板关了停秒表，不泄漏

    const bind = (id, key, parse = (v) => v, after) => {
        $(id).addEventListener('change', (e) => {
            settings[key] = parse(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
            saveSettings();
            warnedNoConfig = false;
            after?.();
            renderPanel();
        });
    };
    bind('#stml_api_base', 'apiBase', (v) => v.trim());
    bind('#stml_api_key', 'apiKey', (v) => v.trim());
    bind('#stml_model', 'model', (v) => v.trim());
    bind('#stml_auto', 'autoEnabled', Boolean, maybeAutoSummarize);
    bind('#stml_interval', 'interval', (v) => Math.max(1, Number(v) || 10));
    bind('#stml_inject', 'injectEnabled', Boolean, refreshInjection);
    bind('#stml_depth', 'injectDepth', (v) => Math.max(0, Math.min(50, Number(v) || 0)), refreshInjection);
    bind('#stml_hide', 'hideEnabled', Boolean, async () => { applyHide(); await getContext()?.saveChat?.(); });
    bind('#stml_keep', 'hideKeepRecent', (v) => Math.max(0, Number(v) || 0), applyHide);
    bind('#stml_guidance_depth', 'guidanceDepth', (v) => Math.max(0, Math.min(50, Number(v) || 0)), refreshInjection);

    $('#stml_world_refresh').onclick = () => renderWorldList();
    $('#stml_world_add').onclick = async () => {
        const name = $('#stml_world_manual').value.trim();
        const st = getState();
        if (!name || !st) return;
        st.worldBooks = [...new Set([...st.worldBooks, name])];
        $('#stml_world_manual').value = '';
        await saveState();
        renderWorldList();
    };
    $('#stml_parse_world').onclick = () => { if (parsingWorld) parseCtrl?.abort(); else parseWorldBooks(); };
    $('#stml_save_digest').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.worldDigest = $('#stml_digest').value.trim();
        await saveState();
        toast('success', '提要已保存');
    };
    $('#stml_clear_digest').onclick = async () => {
        if (!confirm('清空本聊天的世界书提要？世界书本身不受影响。')) return;
        const st = getState();
        if (!st) return;
        st.worldDigest = '';
        await saveState();
        renderPanel();
        toast('success', '提要已清空');
    };
    $('#stml_guidance_on').addEventListener('change', async (e) => {
        const st = getState();
        if (!st) return;
        st.guidanceEnabled = e.target.checked;
        await saveState();
        refreshInjection();
        if (st.guidanceEnabled && !st.guidance.trim()) toast('info', '指导已启用：点「生成指导」，或等下次总结后自动生成');
    });
    $('#stml_gen_guidance').onclick = () => { if (generatingGuidance) guidanceCtrl?.abort(); else generateGuidance(); };
    $('#stml_save_guidance').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.guidance = $('#stml_guidance').value.trim();
        await saveState();
        refreshInjection();
        toast('success', '指导已保存');
    };
    $('#stml_delete_guidance').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.guidance = '';
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', '指导已删除，不再注入（下次总结或手动生成会产生新的）');
    };

    $('#stml_summarize').onclick = () => { if (summarizing) summarizeCtrl?.abort(); else summarize({ manual: true }); };
    $('#stml_save_archive').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.archive = $('#stml_archive').value.trim();
        st.updatedAt = Date.now();
        await saveState();
        refreshInjection();
        toast('success', '档案已保存');
    };
    $('#stml_clear').onclick = async () => {
        if (!confirm('清空本聊天的档案和总结进度？聊天记录本身不受影响。')) return;
        const ctx = getContext();
        if (ctx?.chatMetadata) {
            const old = getState();
            ctx.chatMetadata[META_KEY] = {
                archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0,
                worldBooks: old?.worldBooks || [], worldDigest: old?.worldDigest || '',
                guidance: '', guidanceEnabled: old?.guidanceEnabled || false,
            };
        }
        applyHide();
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', '本聊天档案已清空');
    };
    $('#stml_reset_progress').onclick = async () => {
        const st = getState();
        const chat = getContext()?.chat || [];
        if (!st) return;
        const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
        if (changedAt >= 0) {
            st.summarizedUpTo = changedAt - 1;
            st.fingerprints.length = changedAt;
            await saveState();
            applyHide();
        }
        warnedHistory = false;
        renderPanel();
        toast('info', '进度已重置到变动点前，档案保留，点「立即总结」重新合并');
    };
    $('#stml_export').onclick = () => {
        const st = getState();
        const blob = new Blob([st?.archive || ''], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = '剧情档案.txt';
        a.click();
        URL.revokeObjectURL(a.href);
    };
    $('#stml_import_btn').onclick = () => $('#stml_import').click();
    $('#stml_import').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = normalizeArchive(await file.text());
        const st = getState();
        if (!st) return;
        st.archive = text;
        st.updatedAt = Date.now();
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', validateArchive(text).ok ? '档案已导入' : '档案已导入（标题不完整，建议检查）');
        e.target.value = '';
    };
    $('#stml_fetch_models').onclick = async () => {
        const t0 = Date.now();
        setActivity('test', '获取模型列表，等待 API 返回');
        try {
            const models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            $('#stml_models').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
            clearFailure('test');
            toast('success', `获取到 ${models.length} 个模型（耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒），点模型框选择`);
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '获取模型列表', msg);
            toast('error', '获取模型列表失败：' + msg);
        } finally { clearActivity('test'); }
    };
    $('#stml_test').onclick = async () => {
        const t0 = Date.now();
        setActivity('test', '测试连接，等待 API 返回');
        try {
            const models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            clearFailure('test');
            const cur = settings.model?.trim();
            const warn = cur && models.length && !models.includes(cur) ? `；注意：当前填的模型「${cur}」不在列表里` : '';
            toast('success', `连接正常：获取到 ${models.length} 个模型，耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒${warn}`);
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '测试连接', msg);
            toast('error', '连接失败：' + msg);
        } finally { clearActivity('test'); }
    };
}

function openPanel() {
    if (!$('#stml_dialog')) {
        document.body.insertAdjacentHTML('beforeend', panelHtml());
        bindPanel();
    }
    fillSettingsForm();
    renderPanel();
    renderWorldList();
    const dlg = $('#stml_dialog');
    if (!dlg.open) dlg.showModal();
    ensureStatusTimer(); // 有任务在跑时恢复秒数更新
}

function mountLauncher() {
    if ($('#stml_wand_button')) return;
    const menu = $('#extensionsMenu');
    if (menu) {
        const btn = document.createElement('div');
        btn.id = 'stml_wand_button';
        btn.className = 'list-group-item flex-container flexGap5';
        btn.innerHTML = '<div class="fa-solid fa-book-open extensionsMenuExtensionButton"></div><span>剧情档案</span>';
        btn.addEventListener('click', openPanel);
        menu.append(btn);
    } else {
        const btn = document.createElement('button');
        btn.id = 'stml_wand_button';
        btn.className = 'stml_floating';
        btn.textContent = '档案';
        btn.title = '轻量剧情档案';
        btn.addEventListener('click', openPanel);
        document.body.append(btn);
    }
}

/* ---------------- 初始化 ---------------- */

function onEvents(names, handler) {
    const ctx = getContext();
    const source = ctx?.eventSource || globalThis.eventSource;
    const types = ctx?.event_types || globalThis.event_types || {};
    if (typeof source?.on !== 'function') return;
    for (const name of names) if (types[name]) source.on(types[name], handler);
}

function init() {
    loadSettings();
    mountLauncher();
    // 菜单可能晚于扩展加载出现，补挂一次
    setTimeout(mountLauncher, 2000);
    refreshInjection();
    onEvents(['MESSAGE_RECEIVED'], () => { refreshInjection(); maybeAutoSummarize(); });
    onEvents(['GENERATION_STARTED', 'MESSAGE_SENT'], refreshInjection);
    onEvents(['CHAT_CHANGED'], () => { warnedHistory = false; refreshInjection(); applyHide(); renderPanel(); renderWorldList(); });
    onEvents(['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED'], () => { renderPanel(); });
    console.log('[st-memory-lite] 已加载');
}

if (typeof document !== 'undefined' && globalThis.SillyTavern) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}
