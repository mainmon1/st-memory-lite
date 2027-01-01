/**
 * ST Memory Lite 纯逻辑 + API 客户端 + 面板模板（1.4.3）
 * 从 index.js 拆出：单文件过大 GitHub 推不上去。index.js 只留宿主接触面/UI/流水线。
 */

export const EXT_ID = 'st-memory-lite';
export const VERSION = '1.4.3';
export const META_KEY = 'st_memory_lite';
export const HIDE_MARKER = '__st_memory_lite_hidden';
export const HEADINGS = ['【当前剧情】', '【关键事件链】', '【人物关系】', '【内心状态】', '【心理变化及原因】', '【未决事项】'];
export const GUIDANCE_HEADINGS = ['【接下来往哪走】', '【不能怎么写】', '【突出什么】'];
export const TRIGGER_HEADING = '【触发条目】';
export const GUIDANCE_KEY = EXT_ID + '_guidance';
export const FLOOR_HEADING = '【逐楼小结】';
export const FLOOR_KEYS = { recent: EXT_ID + '_floor_recent', older: EXT_ID + '_floor_older' };
export const FLOOR_RECENT_COUNT = 10; // 最近约 10 条逐楼小结注入 depth 4，更早的 depth 8
export const TRIGGER_KEYS = {
strong: EXT_ID + '_trigger_strong',
medium: EXT_ID + '_trigger_medium',
weak: EXT_ID + '_trigger_weak',
};
/** 条目总数超过这个数才用便宜模型分块打标签；不超过只用本地目录。 */
export const TAG_THRESHOLD = 30;
export const WEIGHTS = ['strong', 'medium', 'weak'];
export const WEIGHT_LABEL = { strong: '强', medium: '中', weak: '弱'};
const WEIGHT_RANK = { strong: 3, medium: 2, weak: 1};

export const DEFAULT_SETTINGS = {
apiBase: '', apiKey: '', model: '',
autoEnabled: true,
intervalRounds: 2, intervalChoice: '2', // 每 N 轮（1 轮 = 一轮 AI 回复）
pipelineMode: 'B', // A 一次调用全干 / B 两次调用（先总结再选条目+指导）
constantWeight: 'strong', // 常驻条目强制权重下限：strong/medium/weak/none
injectEnabled: true, injectDepth: 2,
hideEnabled: false, hideKeepRecent: 12,
guidanceDepth: 1,
floorSummaryEnabled: true, // 逐楼小结注入开关（生成与存储照常，关掉只是不注入）
floorSummaryInjectChars: 6000, // 逐楼小结注入总字数上限，超了从最旧丢注入（不删存储）
floorBookSyncEnabled: true, // 逐楼小结同步成「前置剧情」世界书（开时关内部逐楼注入防双份）
summaryChunkChars: 12000, // 单段总结总输入上限（字）：模型吃得下就一次多吃，超限自动降档
learnedChunkLimits: {}, // 按模型名记上次成功档位，下次直接用该档不再先撞 400
apiProfiles: [], // 多方案：[{name,apiBase,apiKey,model}]，Key 只存本地 settings，不进导出档案
activeProfileName: '', // 当前方案名
scrollTopEnabled: true, // 「回本轮回复顶部」悬浮钮（默认右下角，可拖动）
scrollTopPos: null, // 拖动后位置 {x,y} 0-1 比例（相对可移动范围），null=默认右下角
};


/* ---------------- API 多方案（纯逻辑） ---------------- */

/** 清洗方案数组：只留有名有姓的，字段转字符串，同名后者覆盖前者。 */
export function sanitizeApiProfiles(list) {
const out = [];
if (!Array.isArray(list)) return out;
for (const p of list) {
if (!p || typeof p !== 'object') continue;
const name = String(p.name ?? '').trim();
if (!name) continue;
const profile = { name, apiBase: String(p.apiBase ?? '').trim(), apiKey: String(p.apiKey ?? '').trim(), model: String(p.model ?? '').trim() };
const i = out.findIndex((x) => x.name === name);
if (i >= 0) out[i] = profile; else out.push(profile);
}
return out;
}

/** 保存方案：同名覆盖，返回新数组（不改原数组）。 */
export function upsertApiProfile(profiles, profile) {
const clean = sanitizeApiProfiles([...(Array.isArray(profiles) ? profiles : []), profile]);
return clean;
}

/** 删除方案，返回新数组。 */
export function deleteApiProfile(profiles, name) {
return sanitizeApiProfiles(profiles).filter((p) => p.name !== String(name ?? '').trim());
}

/** 切换方案：把方案三字段填进 settings 并记当前方案名；找不到原样返回 false。 */
export function applyApiProfile(settings, name) {
const p = sanitizeApiProfiles(settings?.apiProfiles).find((x) => x.name === String(name ?? '').trim());
if (!p) return false;
settings.apiBase = p.apiBase; settings.apiKey = p.apiKey; settings.model = p.model;
settings.activeProfileName = p.name;
return true;
}

/** 最后一条 AI 回复的下标（非用户、非系统）；没有返回 -1。回顶按钮靠它定位。 */
export function lastAiReplyIndex(chat) {
if (!Array.isArray(chat)) return -1;
for (let i = chat.length - 1; i >= 0; i--) {
const m = chat[i];
if (m && !m.is_user && !m.is_system) return i;
}
return -1;
}

/* ---------------- 回顶按钮拖动位置（纯逻辑） ---------------- */

export const SCROLL_TOP_SIZE = 46;
export const SCROLL_TOP_DRAG_THRESHOLD = 8; // 移动超过 8px 算拖动，不触发回顶

/** 清洗拖动位置：{x,y} 均为有限数才保留，钳到 0-1；否则 null（默认位置）。 */
export function sanitizeScrollTopPos(pos) {
if (!pos || typeof pos !== 'object') return null;
const x = Number(pos.x); const y = Number(pos.y);
if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
return { x: clamp01(x), y: clamp01(y) };
}

/** 像素坐标钳制在视口内（按钮不超出屏幕）。 */
export function clampScrollTopPx(x, y, viewportW, viewportH, size = SCROLL_TOP_SIZE) {
const maxX = Math.max(0, (Number(viewportW) || 0) - size);
const maxY = Math.max(0, (Number(viewportH) || 0) - size);
return {
x: Math.min(maxX, Math.max(0, Number(x) || 0)),
y: Math.min(maxY, Math.max(0, Number(y) || 0)),
};
}

/** 比例位置 → 像素（按可移动范围换算，窗口变化后仍在视口内）。 */
export function scrollTopPosToPx(pos, viewportW, viewportH, size = SCROLL_TOP_SIZE) {
const p = sanitizeScrollTopPos(pos) || { x: 1, y: 1 };
return clampScrollTopPx(p.x * Math.max(0, viewportW - size), p.y * Math.max(0, viewportH - size), viewportW, viewportH, size);
}

/** 像素 → 比例位置（存 settings，换窗口尺寸按比例还原）。 */
export function scrollTopPxToPos(x, y, viewportW, viewportH, size = SCROLL_TOP_SIZE) {
const px = clampScrollTopPx(x, y, viewportW, viewportH, size);
const rangeX = Math.max(0, viewportW - size); const rangeY = Math.max(0, viewportH - size);
return { x: rangeX ? px.x / rangeX : 0, y: rangeY ? px.y / rangeY : 0 };
}

/** 是否算拖动（与点击区分）。 */
export function isScrollTopDrag(dx, dy, threshold = SCROLL_TOP_DRAG_THRESHOLD) {
return Math.hypot(Number(dx) || 0, Number(dy) || 0) > threshold;
}

/**
* 设置迁移：旧版 interval 是「每几楼」。旧值 1–3 直接当轮数；
* 旧值 >3（如默认 10 楼）不硬换算成轮数（会突然变得很少跑或很费），重置为 2 轮。
*/
export function migrateSettings(saved = {}) {
const s = {...DEFAULT_SETTINGS,...(saved && typeof saved === 'object'? saved: {})};
if (saved?.intervalRounds == null) {
const old = Number(saved?.interval);
s.intervalRounds = old >= 1 && old <= 3? Math.floor(old): 2;
}
s.intervalRounds = Math.max(1, Math.floor(Number(s.intervalRounds) || 2));
s.intervalChoice = saved?.intervalChoice === 'custom'
? 'custom'
: ([1, 2, 3].includes(s.intervalRounds)? String(s.intervalRounds): 'custom');
delete s.interval;
if (!['A', 'B'].includes(s.pipelineMode)) s.pipelineMode = 'B';
if (![...WEIGHTS, 'none'].includes(s.constantWeight)) s.constantWeight = 'strong';
s.summaryChunkChars = clampChunkChars(s.summaryChunkChars);
s.floorSummaryEnabled = s.floorSummaryEnabled !== false;
s.floorSummaryInjectChars = clampFloorInjectChars(s.floorSummaryInjectChars);
s.floorBookSyncEnabled = s.floorBookSyncEnabled !== false;
s.learnedChunkLimits = sanitizeLearnedChunkLimits(s.learnedChunkLimits);
s.apiProfiles = sanitizeApiProfiles(s.apiProfiles);
s.activeProfileName = String(s.activeProfileName ?? '').trim();
if (!s.apiProfiles.length && (String(s.apiBase ?? '').trim() || String(s.apiKey ?? '').trim() || String(s.model ?? '').trim())) {
// 旧版单配置自动迁移为「默认方案」，切换源头不用反复输入
s.apiProfiles = [{ name: '默认方案', apiBase: String(s.apiBase ?? '').trim(), apiKey: String(s.apiKey ?? '').trim(), model: String(s.model ?? '').trim() }];
s.activeProfileName = '默认方案';
}
if (s.activeProfileName && !s.apiProfiles.some((p) => p.name === s.activeProfileName)) s.activeProfileName = '';
s.scrollTopEnabled = s.scrollTopEnabled !== false;
s.scrollTopPos = sanitizeScrollTopPos(s.scrollTopPos);
return s;
}

/* ---------------- 纯逻辑（可单测） ---------------- */

/** 清洗消息正文：剥推理标签、生图等标签、HTML 噪音。 */
export function cleanText(raw) {
let t = String(raw?? '');
t = t.replace(/<(think|analysis|reasoning|thinking)[\s\S]*?<\/\1>/gi, ' ');
t = t.replace(/<(think|analysis|reasoning|thinking)>[\s\S]*$/gi, ' ');
t = t.replace(/\[(image|voice|video)\][\s\S]*?\[\/\1\]/gi, ' ');
t = t.replace(/\[(image|voice|video)[^\]]*\]/gi, ' ');
t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n');
t = t.replace(/<[^>]+>/g, ' ');
t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
return t.replace(/[ \t]+/g, ' ').replace(/\x20?\n\x20?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 标题别名：弱模型常把标题写成近义词，能认就认。 */
export const HEADING_ALIASES = {
'当前剧情': ['当前剧情', '剧情进展', '当前进展', '剧情现状'],
'关键事件链': ['关键事件链', '事件链', '关键事件', '重要事件'],
'人物关系': ['人物关系', '角色关系', '人物关系网'],
'内心状态': ['内心状态', '心理状态', '内心想法'],
'心理变化及原因': ['心理变化及原因', '心理变化', '心理转变及原因', '心理转变'],
'未决事项': ['未决事项', '未决问题', '待解决事项', '伏笔与未决'],
'接下来往哪走': ['接下来往哪走', '剧情走向', '下一步走向'],
'不能怎么写': ['不能怎么写', '写作红线', '注意事项'],
'突出什么': ['突出什么', '重点突出', '突出重点'],
};
const headingCore = (h) => String(h).replace(/^[【\[]|[】\]]$/g, '');
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
* 宽容找标题：带括号、粗体、井号、冒号、单独一行、别名都认。
* 返回 [{heading,start,end}] 按出现顺序。
*/
export function findHeadingMatches(text, headings) {
const t = String(text?? '');
const matches = [];
for (const h of headings) {
const aliases = HEADING_ALIASES[headingCore(h)] || [headingCore(h)];
for (const alias of aliases) {
const a = escapeRegExp(alias);
// 装饰版：带括号/粗体/井号/列表标记，核心后可跟冒号
const decorated = new RegExp(
'(^|\\n)[ \\t]*(?:#{1,6}[ \\t]*)?(?:[-*+][ \\t]*)?(?:\\d+[.、)][ \\t]*)?'
+ '(?:(?:\\*\\*|__)[ \\t]*)?[【\\[(（《][ \\t]*(?:\\*\\*|__)?' + a + '(?:\\*\\*|__)?[ \\t]*[】\\])）》][ \\t]*(?:\\*\\*|__)?[ \\t]*[:：]?'
+ '|(^|\\n)[ \\t]*(?:#{1,6}[ \\t]+|[-*+][ \\t]+|\\d+[.、)][ \\t]*)(?:\\*\\*|__)?' + a + '(?:\\*\\*|__)?[ \\t]*[:：]?'
+ '|(^|\\n)[ \\t]*(?:\\*\\*|__)' + a + '(?:\\*\\*|__)[ \\t]*[:：]?'
+ '|(^|\\n)[ \\t]*' + a + '[ \\t]*[:：]'
+ '|(^|\\n)[ \\t]*' + a + '[ \\t]*(?=\\n|$)',
'g');
let m;
while ((m = decorated.exec(t)) !== null) {
matches.push({ heading: h, start: m.index + (m[1] || m[2] || m[3] || m[4] || m[5] ? 1 : 0), end: m.index + m[0].length });
if (m[0].length === 0) decorated.lastIndex++;
}
}
}
matches.sort((x, y) => x.start - y.start || y.end - x.end);
// 去掉重叠命中（同一位置别名重复命中）
const out = [];
for (const m of matches) {
if (out.length && m.start < out[out.length - 1].end) continue;
out.push(m);
}
return out;
}
/** 按标题切段：{sections:{标题:内容}, found:[有内容的标题], missing:[缺失或空段]}。重复标题取最长一段。 */
export function parseHeadedSections(text, headings) {
const t = stripFences(text);
const matches = findHeadingMatches(t, headings);
const sections = {};
for (let i = 0; i < matches.length; i++) {
const content = t.slice(matches[i].end, i + 1 < matches.length ? matches[i + 1].start : t.length)
.replace(/^[ \\t]*[:：][ \\t]*/, '').trim();
if (!sections[matches[i].heading] || content.length > sections[matches[i].heading].length) {
sections[matches[i].heading] = content;
}
}
const found = headings.filter((h) => sections[h]?.trim());
const missing = headings.filter((h) => !sections[h]?.trim());
return { sections, found, missing };
}
/**
* 旧段保护合并：新结果缺哪段就用旧档案对应段补齐，实在没有填「（暂无）」，
* 按标准标题顺序重组。至少认出一段才算 ok；六段全缺才失败。
*/
export function mergeHeadedSections(newText, oldText, headings) {
const fresh = parseHeadedSections(newText, headings);
const old = parseHeadedSections(oldText, headings);
const filledFromOld = [];
const parts = headings.map((h) => {
let content = fresh.sections[h]?.trim();
if (!content) {
content = old.sections[h]?.trim() || '（暂无）';
if (old.sections[h]?.trim()) filledFromOld.push(h);
}
return h + '\n' + content;
});
return { text: parts.join('\n\n'), ok: fresh.found.length > 0, found: fresh.found, missing: fresh.missing, filledFromOld };
}
export const repairArchive = (newText, oldArchive) => mergeHeadedSections(newText, oldArchive, HEADINGS);
export const repairGuidance = (newText, oldGuidance) => mergeHeadedSections(newText, oldGuidance, GUIDANCE_HEADINGS);

/** 标题齐全（宽容识别，顺序不限）才算完整。 */
export function validateHeadings(text, headings) {
const { missing } = parseHeadedSections(text, headings);
return missing.length ? { ok: false, missing: missing[0] } : { ok: true };
}

export const validateArchive = (text) => validateHeadings(text, HEADINGS);
export const validateGuidance = (text) => validateHeadings(text, GUIDANCE_HEADINGS);

/** 去掉模型可能带的代码围栏和首个标题前废话。 */
export function normalizeHeaded(text, headings) {
let t = stripFences(text);
const matches = findHeadingMatches(t, headings);
if (matches.length && matches[0].start > 0) t = t.slice(matches[0].start).trim();
return t;
}

export const normalizeArchive = (text) => normalizeHeaded(text, HEADINGS);

/** 去掉代码围栏（触发清单/标签行这类非标题格式用）。 */
export function stripFences(text) {
return String(text?? '').trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
}

/** FNV-1a 指纹，用于检测已总结楼层被编辑/删除、世界书条目改动。 */
export function fingerprint(text) {
let h = 0x811c9dc5;
const s = String(text?? '');
for (let i = 0; i < s.length; i++) {
h ^= s.charCodeAt(i);
h = Math.imul(h, 0x01000193) >>> 0;
}
return h.toString(36) + ':' + s.length;
}

export const isCountable = (m) => Boolean(m) &&!(m.is_system &&!m.extra?.[HIDE_MARKER]);

/**
* 选取增量楼层：summarizedUpTo 之后的可计数消息，最多 maxCount 条、maxChars 字。
* 总结只吃新楼层，靠 summarizedUpTo + 指纹防重复、防历史变动。
*/
export const SUMMARY_MAX_COUNT = 100; // 楼数基本不设限，由字数上限决定一段吃多少，少调用省用量
export const SUMMARY_MAX_CHARS = 12000;
export const ADAPTIVE_CHAR_STEPS = [6000, 3000, 1500, 800];
/** 单段上限钳制：800–60000 字，非法值回默认 12000。 */
export function clampChunkChars(v) {
const n = Math.floor(Number(v));
if (!Number.isFinite(n) || n <= 0) return SUMMARY_MAX_CHARS;
return Math.max(800, Math.min(60000, n));
}
/** 逐楼小结注入上限钳制：500–60000 字，非法值回默认 6000。 */
export function clampFloorInjectChars(v) {
const n = Math.floor(Number(v));
if (!Number.isFinite(n) || n <= 0) return 6000;
return Math.max(500, Math.min(60000, n));
}
/** 降级阶梯：设定值起，只降不升、去重。设定 12000 → [12000,6000,3000,1500,800]；设定 2000 → [2000,1500,800]。 */
export function adaptiveSteps(setting) {
const start = clampChunkChars(setting);
return [start, ...ADAPTIVE_CHAR_STEPS.filter((n) => n < start)];
}
/** 清洗持久化的成功档位表：只留 800–60000 的数字。 */
export function sanitizeLearnedChunkLimits(obj) {
const out = {};
if (obj && typeof obj === 'object') {
for (const [k, v] of Object.entries(obj)) {
const n = Math.floor(Number(v));
if (k && Number.isFinite(n) && n >= 800 && n <= 60000) out[k] = n;
}
}
return out;
}
/**
* 本次起始档位：该模型记过成功档且不超过当前设定就直接用它（不再先撞 400）；
* 没记过/换了模型/设定调小了，用设定值。
*/
export function effectiveChunkLimit(settingsLike) {
const setting = clampChunkChars(settingsLike?.summaryChunkChars);
const learned = Math.floor(Number(settingsLike?.learnedChunkLimits?.[settingsLike?.model?.trim()]));
if (Number.isFinite(learned) && learned >= 800 && learned <= setting) return learned;
return setting;
}
/** HTTP 400 且错误提到 token/超限/过长：可缩小输入重试。 */
export function isTokenLimitError(err) {
const text = `${err?.message || ''} ${err?.detail || ''}`;
return Number(err?.status) === 400 && /token|exceed|too long|context|length|maximum/i.test(text);
}
/** 当前字数上限的下一档；已到最小档返回 0。 */
export function nextAdaptiveChars(current, setting = SUMMARY_MAX_CHARS) {
const steps = adaptiveSteps(setting).filter((n) => n < current);
return steps.length ? steps[0] : 0;
}
/** 总预算含档案+模板：新对话可用字数 = 总上限 - 提示词固定开销，保底 200。 */
export function chunkCharsForBudget(totalLimit, overheadChars) {
return Math.max(200, Number(totalLimit) - Math.max(0, Number(overheadChars) || 0));
}
/**
* partial={index,offset} 表示该楼已总结到清洗文本的 offset 处（单楼超长分段）。
* 返回 nextPartial 表示本段末尾楼层未吃完，下段从 offset 继续，不丢楼层。
*/
export function selectIncremental(chat, summarizedUpTo, { maxCount = SUMMARY_MAX_COUNT, maxChars = SUMMARY_MAX_CHARS, partial = null} = {}) {
const indices = [];
const lines = [];
let chars = 0;
let nextPartial = null;
let lastIndex = summarizedUpTo;
for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) {
const m = chat[i];
if (!isCountable(m)) { if (!lines.length && !nextPartial) lastIndex = i; continue; }
const full = cleanText(m.mes);
const offset = partial && partial.index === i ? Math.min(Math.max(0, Number(partial.offset) || 0), full.length) : 0;
const body = full.slice(offset);
if (!body) { indices.push(i); lastIndex = i; continue; }
if (indices.length >= maxCount) break;
const budget = maxChars - chars;
if (body.length > budget) {
if (lines.length) break;
const note = '…（本楼过长，已截断，剩余下段继续）';
const take = Math.max(1, budget - note.length);
indices.push(i);
lines.push(`第${i + 1}楼 ${m.is_user? '用户': (m.name || '角色')}：${body.slice(0, take)}${note}`);
nextPartial = { index: i, offset: offset + take };
break;
}
indices.push(i);
lastIndex = i;
chars += body.length;
lines.push(`第${i + 1}楼 ${m.is_user? '用户': (m.name || '角色')}：${body}`);
}
return { indices, text: lines.join('\n\n'), lastIndex, nextPartial, truncated: Boolean(nextPartial)};
}

/** 距上次总结还有多少条可计数消息。 */
export function pendingCount(chat, summarizedUpTo) {
let n = 0;
for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) if (isCountable(chat[i])) n++;
return n;
}

/** 最近 N 条可计数消息的清洗文本（选条目时给模型看当前场景）。 */
export function recentCleanText(chat, count = 6, maxChars = 800) {
const lines = [];
let chars = 0;
for (let i = (chat?.length || 0) - 1; i >= 0 && lines.length < count; i--) {
const m = chat[i];
if (!isCountable(m)) continue;
let body = cleanText(m.mes);
if (!body) continue;
const budget = maxChars - chars;
if (budget <= 0) break;
if (body.length > budget) body = body.slice(0, Math.max(1, budget - 1)) + '…';
chars += body.length;
lines.unshift(`${m.is_user? '用户': (m.name || '角色')}：${body}`);
}
return lines.join('\n\n');
}

/** 找第一个与已存指纹不符的已总结楼层；无变动返回 -1。 */
export function findHistoryChange(chat, summarizedUpTo, fingerprints) {
if (!Array.isArray(fingerprints)) return -1;
for (let i = 0; i <= summarizedUpTo; i++) {
const fp = fingerprints[i];
if (!fp) continue;
if (i >= (chat?.length || 0) || fingerprint(chat[i]?.mes)!== fp) return i;
}
return -1;
}

export function buildPrompt(oldArchive, newText) {
return [
'你是一个剧情档案维护员。下面给你一份旧档案和一段新对话（每楼标注了楼号），请输出两部分：更新后的完整主线档案 + 本段逐楼小结。',
'',
'硬性规则：',
'1. 先输出档案正文，再输出【逐楼小结】段，不要解释、不要代码围栏。',
'2. 必须按顺序使用这六个标题，一字不差：' + HEADINGS.join(' '),
'3. 没变化的段落原样保留，只改动有变化的部分。',
'4. 总长控制在约1500字以内；过时细节删掉，只留对后续剧情有用的。',
'5. 不许脑补：内心状态只记对话中有依据的，没有依据写「未明示」。区分主观认知（某人以为）与客观事实（实际发生），不要混为一谈。',
'6. 【内心状态】记主角的情绪、目标、以及他对其他人的看法；配角只记关系和一句话状态。',
'7. 【心理变化及原因】记心理从什么变成什么，并写明是哪件事触发的。',
'8. 【未决事项】记伏笔、秘密、误会、未兑现的承诺。',
...FLOOR_RULES,
'',
'旧档案：',
oldArchive?.trim()? oldArchive.trim(): '（空，这是第一次总结）',
'',
'新对话：',
newText,
].join('\n');
}

/* ---------------- 逐楼小结（第二层记忆，只追加不合并） ---------------- */

const FLOOR_RULES = [
'逐楼小结规则（档案之后输出，缺了不影响档案，但请尽量写）：',
'9. 档案六段之后另起一行写【逐楼小结】，然后逐楼写本段新对话的详细小结，每行一条，格式严格为「第X楼：……」。',
'10. 每楼 1-3 句、100-200 字，记清谁做了什么、说了什么关键的话、情绪和关系变化；不要只写梗概，要保留细节。',
'11. 本段楼层很多时可以 2-3 楼合并一条，格式「第X-Y楼：……」，每条不超过 450 字；单楼一条不超过 200 字。',
'12. 楼号必须用新对话里标注的真实楼号，只写本段新楼层，不要重复旧楼层，不要脑补。',
];

/** 找【逐楼小结】标记位置（宽容：括号/粗体/井号/冒号变体都认），找不到返回 -1。 */
export function findFloorHeading(text) {
const m = String(text?? '').match(/(^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[【\[(（《][ \t]*(?:逐楼小结|逐楼总结|楼层小结|每楼小结)[ \t]*[】\])）》][ \t]*(?:\*\*|__)?[ \t]*[:：]?/);
return m ? m.index + (m[1] ? 1 : 0) : -1;
}

/**
* 解析逐楼小结段：每行「第X楼：…」或「第X-Y楼：…」，无「第/楼」字、续行、列表标记都宽容。
* 返回 [{from,to,text}]（楼号为 1 起的展示楼号），按 from 排序、同范围去重取最长，单条截 600 字。
* 解析不到返回空数组——调用方照常推进主线档案，不因小结缺失失败。
*/
export function parseFloorSummaries(text) {
const t = stripFences(text);
const at = findFloorHeading(t);
const scope = at >= 0 ? t.slice(at) : t;
// 逐楼段到触发清单/指导标题为止，避免吃进后面的内容
const cut = [scope.indexOf(TRIGGER_HEADING), ...findHeadingMatches(scope, GUIDANCE_HEADINGS).map((m) => m.start)]
.filter((i) => i > 0).sort((a, b) => a - b)[0];
const body = cut ? scope.slice(0, cut) : scope;
const byRange = new Map();
let cur = null;
const flush = () => {
if (!cur) return;
cur.text = cur.text.replace(/\s+/g, ' ').trim().slice(0, 600);
if (cur.text) {
const key = cur.from + '-' + cur.to;
if (!byRange.has(key) || cur.text.length > byRange.get(key).text.length) byRange.set(key, cur);
}
cur = null;
};
for (const rawLine of body.split('\n')) {
const line = rawLine.trim().replace(/^[-*+•]\s*/, '');
const m = line.match(/^第?\s*(\d{1,6})\s*(?:[-~～—–至到]\s*第?\s*(\d{1,6}))?\s*楼\s*[:：、.．]\s*(.+)$/)
|| line.match(/^第\s*(\d{1,6})\s*(?:[-~～—–至到]\s*第?\s*(\d{1,6}))?\s*楼\s+(.+)$/);
if (m) {
flush();
const from = Number(m[1]);
const to = Math.max(from, Number(m[2] || m[1]));
cur = { from, to, text: m[3].trim() };
} else if (cur && line && !line.includes('逐楼小结')) {
cur.text += ' ' + line; // 续行并入上一条
}
}
flush();
return [...byRange.values()].sort((a, b) => a.from - b.from || a.to - b.to);
}

/** 清洗存下的逐楼小结：只留 {from,to,text} 合法项，排序去重。旧数据没有该字段返回空数组。 */
export function sanitizeFloorSummaries(list) {
if (!Array.isArray(list)) return [];
const clean = list.filter((e) => e && Number.isFinite(Number(e.from)) && typeof e.text === 'string' && e.text.trim())
.map((e) => ({ from: Math.max(1, Math.floor(Number(e.from))), to: Math.max(Math.floor(Number(e.from)), Math.floor(Number(e.to) || Number(e.from))), text: e.text.trim().slice(0, 600) }));
return parseFloorSummaries(clean.map((e) => `第${e.from}${e.to > e.from ? '-' + e.to : ''}楼：${e.text}`).join('\n'));
}

/** 追加逐楼小结：只追加不合并删除；同楼号范围重跑时以新条替换旧条，避免重复堆积。 */
export function appendFloorSummaries(existing, additions) {
const map = new Map(sanitizeFloorSummaries(existing).map((e) => [e.from + '-' + e.to, e]));
for (const e of sanitizeFloorSummaries(additions)) map.set(e.from + '-' + e.to, e);
return [...map.values()].sort((a, b) => a.from - b.from || a.to - b.to);
}

export const formatFloorLine = (e) => `第${e.from}${e.to > e.from ? '-' + e.to : ''}楼：${e.text}`;

/**
* 分层注入拼装：最近约 10 条（depth 4）+ 更早的（depth 8），像世界书不同位置。
* 总字数超上限时从最旧开始丢注入（存储不删），优先保最近的。
* 返回 {recent, older, injectedCount, droppedCount, totalChars}。
*/
export function buildFloorInjection(entries, maxChars = 6000) {
const list = sanitizeFloorSummaries(entries);
const budget = clampFloorInjectChars(maxChars);
const picked = [];
let chars = 0;
for (let i = list.length - 1; i >= 0; i--) {
const line = formatFloorLine(list[i]);
if (picked.length && chars + line.length + 1 > budget) break;
picked.unshift(list[i]);
chars += line.length + 1;
}
const recentEntries = picked.slice(-FLOOR_RECENT_COUNT);
const olderEntries = picked.slice(0, Math.max(0, picked.length - FLOOR_RECENT_COUNT));
const recent = recentEntries.length
? '以下是最近楼层的逐楼详细剧情（每楼小结），请据此保持细节连贯；与最近原文冲突时以原文为准。\n'
+ recentEntries.map(formatFloorLine).join('\n') : '';
const older = olderEntries.length
? '以下是更早楼层的逐楼详细剧情（每楼小结，背景细节），需要时参考，不要强行提及。\n'
+ olderEntries.map(formatFloorLine).join('\n') : '';
return { recent, older, injectedCount: picked.length, droppedCount: list.length - picked.length, totalChars: chars };
}

/** 「前置剧情」世界书名：角色名优先，没有用 chat 标识；清洗非法文件名字符。 */
export function floorBookNameFor(charName, chatId) {
const raw = String(charName || chatId || '未命名聊天').trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || '未命名聊天';
return '前置剧情-' + raw;
}

const floorEntryTemplate = (e, depth) => ({
key: [], keysecondary: [],
comment: `第${e.from}${e.to > e.from ? '-' + e.to : ''}楼`,
content: formatFloorLine(e),
constant: true, vectorized: false, selective: true, selectiveLogic: 0, addMemo: true,
order: e.from * 10, position: 4, // atDepth
disable: false, ignoreBudget: false, excludeRecursion: true, preventRecursion: true,
matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false,
matchCharacterDepthPrompt: false, matchScenario: false, matchCreatorNotes: false,
delayUntilRecursion: 0, probability: 100, useProbability: true,
depth, outletName: '', group: '', groupOverride: false, groupWeight: 100,
scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null,
automationId: '', role: 0, sticky: null, cooldown: null, delay: null, triggers: [],
extensions: { st_memory_lite: { source: 'floor-summary', floorFrom: e.from, floorTo: e.to } },
});

/**
* 把逐楼小结同步进世界书条目表（纯逻辑）：每条一个常驻条目、无触发词、atDepth，
* 最近 10 条 depth 4、更早 depth 8，order 按楼号递增。
* 只增改带 extensions.st_memory_lite 标记的自有条目；用户自己的条目原样保留；
* 小结被删后对应自有条目 disable（不删，防误伤）。返回新 entries 对象。
*/
export function buildFloorBookEntries(existingEntries, floorSummaries) {
const list = sanitizeFloorSummaries(floorSummaries);
const entries = {};
const oursByRange = new Map();
let maxUid = -1;
const pairs = Array.isArray(existingEntries)
? existingEntries.map((e, i) => [e?.uid ?? i, e])
: Object.entries(existingEntries || {});
for (const [uidKey, e] of pairs) {
if (!e || typeof e !== 'object') continue;
const uid = Number(e.uid ?? uidKey);
if (Number.isFinite(uid)) maxUid = Math.max(maxUid, uid);
entries[uidKey] = e;
const mark = e.extensions?.st_memory_lite;
if (mark?.source === 'floor-summary') oursByRange.set(mark.floorFrom + '-' + mark.floorTo, uidKey);
}
const wanted = new Set();
list.forEach((e, i) => {
const depth = i >= list.length - FLOOR_RECENT_COUNT ? 4 : 8;
const range = e.from + '-' + e.to;
wanted.add(range);
const tpl = floorEntryTemplate(e, depth);
const existingKey = oursByRange.get(range);
if (existingKey != null) {
entries[existingKey] = { ...entries[existingKey], ...tpl, uid: entries[existingKey].uid ?? Number(existingKey) };
} else {
maxUid += 1;
entries[maxUid] = { uid: maxUid, ...tpl };
}
});
for (const [range, uidKey] of oursByRange) {
if (!wanted.has(range)) entries[uidKey] = { ...entries[uidKey], disable: true };
}
return entries;
}

/* ---------------- 世界书索引 / 标签 / 触发（纯逻辑） ---------------- */

const entryKeys = (e) => [...(Array.isArray(e?.key)? e.key: []),...(Array.isArray(e?.keysecondary)? e.keysecondary: [])]
.map((k) => String(k).trim()).filter(Boolean);

/**
* 建内部索引：books = [{name, entries}]，entries 可为 ST 的 {uid: entry} 或数组。
* 全局编号从 1 起跨书连续；跳过禁用与空内容条目。
* 每条含 书名/uid/标题/触发词/常驻/原文/长度/指纹，原文只留内存不存 metadata。
*/
export function buildWorldIndex(books) {
const index = [];
for (const book of books || []) {
const name = String(book?.name?? '');
const raw = book?.entries;
const pairs = Array.isArray(raw)
? raw.map((e, i) => [e?.uid?? i, e])
: Object.entries(raw || {});
for (const [uidKey, e] of pairs) {
if (!e || e.disable) continue;
const content = String(e.content?? '').trim();
if (!content) continue;
const keys = entryKeys(e);
const title = String(e.comment || e.name || '').trim() || keys[0] || `条目${uidKey}`;
index.push({
id: index.length + 1,
book: name,
uid: e.uid?? uidKey,
title,
keys,
constant: Boolean(e.constant),
content,
length: content.length,
fingerprint: fingerprint(content),
});
}
}
return index;
}

/** 索引目录行（喂给选条目模型，不含原文；有标签时标签优先展示）。 */
export function formatCatalog(index, tagCache = {}) {
return (index || []).map((e) => {
const tag = tagCache?.[e.fingerprint];
const parts = [`${e.id}｜《${e.book}》${e.title}`];
if (e.constant) parts.push('常驻');
if (e.keys.length) parts.push('触发词:' + e.keys.slice(0, 8).join('、'));
if (tag) parts.push(`类型:${tag.type}`, `触发:${tag.condition}`, `关联:${tag.people}`);
parts.push(`长度${e.length}`);
return parts.join('｜');
}).join('\n');
}

/** 把文本块打包成不超过 maxChars 的分块；单块超长则硬切。 */
export function chunkBlocks(blocks, maxChars = 12000) {
const chunks = [];
let cur = '';
const flush = () => { if (cur) { chunks.push(cur); cur = '';}};
for (const block of blocks || []) {
let b = String(block?? '');
while (b.length > maxChars) {
flush();
chunks.push(b.slice(0, maxChars));
b = b.slice(maxChars);
}
if (!b) continue;
if (cur && cur.length + 2 + b.length > maxChars) flush();
cur = cur? cur + '\n\n' + b: b;
}
flush();
return chunks;
}

/** 待打标签条目拼成文本块：编号|标题|触发词|常驻|内容（截断，够分类即可）。 */
export function formatTagBlocks(entries, contentChars = 800) {
return (entries || []).map((e) => [
`${e.id}|${e.title}`,
e.keys.length? '触发词:' + e.keys.slice(0, 8).join('、'): '',
e.constant? '常驻': '',
'内容:' + e.content.slice(0, contentChars),
].filter(Boolean).join('|'));
}

export function buildTagPrompt(chunkText) {
return [
'你是一个世界书索引员。下面是世界书条目（每条以「编号|标题|…|内容:」开头），请给每条打一个极简标签。',
'',
'硬性规则：',
'1. 每条只输出一行，格式严格为：编号|类型|触发条件|关联人物',
'2. 类型从这些里选一个：人物/地点/势力/规则/物品/事件/其他。',
'3. 触发条件用一句话说清什么场景下该启用这条（如「进入王城时」「提到魔法代价时」），不超过20字。',
'4. 关联人物写相关人名，多个用顿号分隔，没有写「无」。',
'5. 每条都要输出，不要解释、不要代码围栏、不要漏编号。',
'',
'条目：',
chunkText,
].join('\n');
}

/** 解析标签行「编号|类型|触发条件|关联人物」，坏行跳过；validIds 给定时过滤野编号。 */
export function parseTagLines(text, validIds) {
const valid = validIds? new Set(validIds): null;
const out = {};
for (const line of stripFences(text).split('\n')) {
const m = line.trim().match(/^(\d+)\s*[|｜]\s*([^|｜]+?)\s*[|｜]\s*([^|｜]+?)\s*[|｜]\s*(.+?)\s*$/);
if (!m) continue;
const id = Number(m[1]);
if (valid &&!valid.has(id)) continue;
out[id] = { type: m[2].trim(), condition: m[3].trim(), people: m[4].trim()};
}
return out;
}

const sortTriggers = (list) => [...list].sort((a, b) =>
(WEIGHT_RANK[b.weight] - WEIGHT_RANK[a.weight]) || (a.id - b.id));

/**
* 解析触发清单：认「【触发条目】3:强 7:中 12:弱」一行（全/半角冒号、逗号分隔都行，
* 也认 strong/medium/weak）。重复编号取最强；validIds 给定时过滤野编号。
* 返回 [{id, weight}]，按权重降序、编号升序。无有效编号返回空数组。
*/
export function parseTriggerList(text, validIds) {
const t = stripFences(text);
const headAt = t.indexOf(TRIGGER_HEADING);
let scope = t;
if (headAt >= 0) {
scope = t.slice(headAt + TRIGGER_HEADING.length);
const lineEnd = scope.indexOf('\n');
if (lineEnd >= 0) scope = scope.slice(0, lineEnd);
}
const valid = validIds? new Set(validIds): null;
const best = new Map();
const re = /(\d+)\s*[:：]\s*(强|中|弱|strong|medium|weak)/gi;
let m;
while ((m = re.exec(scope))!== null) {
const id = Number(m[1]);
if (valid &&!valid.has(id)) continue;
const weight = { '强': 'strong', '中': 'medium', '弱': 'weak'}[m[2]] || m[2].toLowerCase();
if (!best.has(id) || WEIGHT_RANK[weight] > WEIGHT_RANK[best.get(id)]) best.set(id, weight);
}
return sortTriggers([...best.entries()].map(([id, weight]) => ({ id, weight})));
}

/** 从选条目输出里拆触发清单 + 三栏指导，各自独立校验。 */
export function parseSelectionOutput(text, validIds, oldGuidance = '') {
const t = stripFences(text);
const triggers = parseTriggerList(t, validIds);
const gMatches = findHeadingMatches(t, GUIDANCE_HEADINGS);
let guidance = '';
let guidanceOk = false;
if (gMatches.length) {
const raw = t.slice(gMatches[0].start)
.replace(new RegExp(TRIGGER_HEADING.replace(/[]/g, '\\$&') + '[^\\n]*'), '')
.trim();
const repaired = repairGuidance(raw, oldGuidance);
guidanceOk = repaired.ok;
guidance = repaired.ok ? repaired.text : '';
}
return { triggers, triggersOk: triggers.length > 0, guidance, guidanceOk };
}

/**
* 模式 A 合并输出解析：六标题档案 + 【触发条目】行 + 三栏指导。
* 三部分独立校验，调用方决定部分接受策略（档案合格先接受，触发/指导不合格沿用旧值）。
*/
export function parseCombinedOutput(text, validIds, oldArchive = '', oldGuidance = '') {
const t = stripFences(text);
const aMatches = findHeadingMatches(t, HEADINGS);
const aAt = aMatches.length ? aMatches[0].start : -1;
const trigAt = t.indexOf(TRIGGER_HEADING);
const gMatches = findHeadingMatches(t, GUIDANCE_HEADINGS);
const gAt = gMatches.length ? gMatches[0].start : -1;
const floorAt = findFloorHeading(t);
const archiveEnd = [trigAt, gAt, floorAt].filter((i) => i > aAt).sort((x, y) => x - y)[0] ?? t.length;
const rawArchive = aAt >= 0 ? t.slice(aAt, archiveEnd).trim() : '';
const repaired = repairArchive(rawArchive, oldArchive);
const rest = t.slice(Math.min(...[trigAt, gAt].filter((i) => i >= 0), t.length));
const sel = parseSelectionOutput(rest, validIds, oldGuidance);
const floorSummaries = repaired.ok ? parseFloorSummaries(t) : [];
return { archive: repaired.ok ? repaired.text : '', archiveOk: repaired.ok, archiveMissing: repaired.missing, archiveFilled: repaired.filledFromOld, floorSummaries, ...sel };
}

/** 常驻条目权重下限：模型没选也加入，选了但低于下限则抬到下限；none 表示不强制。 */
export function applyConstantTriggers(triggers, index, constantWeight = 'strong') {
const list = (triggers || []).map((t) => ({...t}));
if (!WEIGHTS.includes(constantWeight)) return sortTriggers(list);
const byId = new Map(list.map((t) => [t.id, t]));
for (const e of index || []) {
if (!e.constant) continue;
const cur = byId.get(e.id);
if (!cur) { const t = { id: e.id, weight: constantWeight}; list.push(t); byId.set(e.id, t);}
else if (WEIGHT_RANK[cur.weight] < WEIGHT_RANK[constantWeight]) cur.weight = constantWeight;
}
return sortTriggers(list);
}

/** 把 [{id,weight}] 补上书名/uid/指纹再存，编号漂移时也能对回原条目。 */
export function enrichTriggers(triggers, index) {
const byId = new Map((index || []).map((e) => [e.id, e]));
return (triggers || []).filter((t) => byId.has(t.id)).map((t) => {
const e = byId.get(t.id);
return { id: e.id, weight: t.weight, book: e.book, uid: e.uid, fp: e.fingerprint};
});
}

/**
* 把存下的触发对回当前索引：优先按书名+uid 对（编号会因选书变化漂移），
* 对不上就丢弃（条目已被删/取消选书）；无书名信息时退回按编号对。
* 返回 [{id, weight, entry}]，同条目重复取最强。
*/
export function resolveTriggers(index, triggers) {
const byBookUid = new Map((index || []).map((e) => [`${e.book}\0${e.uid}`, e]));
const byId = new Map((index || []).map((e) => [e.id, e]));
const best = new Map();
for (const t of triggers || []) {
if (!WEIGHTS.includes(t?.weight)) continue;
const entry = t.book!= null? byBookUid.get(`${t.book}\0${t.uid}`): byId.get(t.id);
if (!entry) continue;
const cur = best.get(entry.id);
if (!cur || WEIGHT_RANK[t.weight] > WEIGHT_RANK[cur.weight]) {
best.set(entry.id, { id: entry.id, weight: t.weight, entry});
}
}
return sortTriggers([...best.values()]);
}

/**
* 按权重档拼注入原文：强/中/弱各一份，调用方用三个 setExtensionPrompt key
* 分深度注入（强深度浅、弱深度深），档内按编号排序，顺序可控。
*/
export function buildTriggerInjection(index, triggers) {
const headers = {
strong: '以下是本轮强触发的世界书设定原文，请严格遵守并自然融入剧情：',
medium: '以下是本轮相关的世界书设定原文，请在剧情中保持与之连贯：',
weak: '以下是弱相关的世界书背景设定，仅在自然时参考，不要强行提及：',
};
const out = { strong: '', medium: '', weak: ''};
const resolved = resolveTriggers(index, triggers);
for (const w of WEIGHTS) {
const items = resolved.filter((t) => t.weight === w).sort((a, b) => a.id - b.id);
if (items.length) {
out[w] = headers[w] + '\n' + items.map((t) => `【${t.entry.title}】\n${t.entry.content}`).join('\n\n');
}
}
return out;
}

/** 指导注入文本：软建议，用户输入优先，防塌房。 */
export function buildGuidanceInjection(guidance) {
const g = String(guidance?? '').trim();
if (!g) return '';
return '以下是剧情指导（方向建议，不是剧本）：请自然地朝这个方向推进，但用户最新输入优先；'
+ '若用户意图与指导冲突，一律以用户为准，不得违背或纠正用户。\n' + g;
}

const SELECTION_RULES = [
'选条目规则：',
'1. 只选与当前场景和接下来一段剧情真正相关的条目，不要全选；不相关的宁可不选。',
'2. 强 = 本轮核心，必须遵守或会出现；中 = 相关，保持连贯；弱 = 背景参考。',
'3. 常驻条目系统会自动加入，可以不列。只能使用目录里存在的编号，不要编编号。',
'指导规则：',
'4. 【接下来往哪走】结合未决事项给 1-3 个方向，不要写具体台词，不要替用户做决定。',
'5. 【不能怎么写】列违背已选条目设定或人物设定的红线。',
'6. 【突出什么】指出下一段最该强调的情绪、关系或悬念。',
'7. 这是方向建议不是剧本：不得要求剧情无视用户接下来输入的内容。指导总长约400字以内。',
];

export function buildSelectionPrompt({ catalog, archive, recentText}) {
return [
'你是一个剧情副驾驶。下面给你世界书索引目录（只有标题/触发词/标签，没有原文）、当前剧情档案和最近对话。',
'请选出本轮该触发的世界书条目，并写一份简短剧情指导。',
'',
'输出格式严格如下，不要解释、不要代码围栏：',
'第一行：【触发条目】编号:强 编号:中 编号:弱（例：【触发条目】3:强 7:中 12:弱）',
'然后按顺序输出三栏指导，标题一字不差：' + GUIDANCE_HEADINGS.join(' '),
'',
...SELECTION_RULES,
'',
'世界书索引目录：',
catalog || '（空）',
'',
'当前剧情档案：',
archive?.trim()? archive.trim(): '（档案为空，剧情刚开始）',
'',
'最近对话：',
recentText?.trim()? recentText.trim(): '（无）',
].join('\n');
}

export function buildCombinedPrompt({ catalog, oldArchive, newText}) {
return [
'你同时是剧情档案维护员和剧情副驾驶。下面给你旧档案、一段新对话和世界书索引目录（只有标题/触发词/标签，没有原文）。',
'请一次完成三件事：把新对话合并进档案、选出本轮该触发的世界书条目、写一份简短剧情指导。',
'',
'输出格式严格如下，不要解释、不要代码围栏：',
'先输出完整档案，必须按顺序使用这六个标题，一字不差：' + HEADINGS.join(' '),
'档案之后输出【逐楼小结】段（逐楼详细小结，规则见下），然后一行：【触发条目】编号:强 编号:中 编号:弱（例：【触发条目】3:强 7:中 12:弱）',
'最后按顺序输出三栏指导，标题一字不差：' + GUIDANCE_HEADINGS.join(' '),
'',
'档案规则：没变化的段落原样保留；总长约1500字以内；不许脑补，内心状态只记有依据的，没有写「未明示」；',
'区分主观认知（某人以为）与客观事实（实际发生）；【未决事项】记伏笔、秘密、误会、未兑现的承诺。',
...FLOOR_RULES,
...SELECTION_RULES,
'',
'旧档案：',
oldArchive?.trim()? oldArchive.trim(): '（空，这是第一次总结）',
'',
'新对话：',
newText,
'',
'世界书索引目录：',
catalog || '（空）',
].join('\n');
}

export function normalizeApiBase(base) {
return String(base?? '').trim().replace(/\/+$/, '');
}

export function extractContent(json) {
const c = json?.choices?.[0]?.message?.content;
return typeof c === 'string'? c: '';
}

export function parseModels(json) {
const arr = Array.isArray(json?.data)? json.data: [];
return arr.map((m) => m?.id).filter((id) => typeof id === 'string' && id).sort();
}

/** 模型下拉选项：当前已填模型不在列表里也保留并选中；空列表只剩占位。 */
export function buildModelOptions(models, current) {
const list = [...new Set((Array.isArray(models)? models: []).filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim()))];
const cur = String(current ?? '').trim();
if (cur && !list.includes(cur)) list.unshift(cur);
if (!list.length) return [{ value: '', label: '（先点「获取模型列表」）', selected: true }];
return list.map((m) => ({ value: m, label: m, selected: m === cur }));
}

/** 下拉加固检查：接口拉到多个模型、渲染后选项却只剩一项，说明面板/代码版本对不上（多半浏览器缓存旧代码）。返回警告文案或空串。 */
export function modelSelectWarning(fetchedCount, optionCount) {
if (Number(fetchedCount) > 1 && Number(optionCount) <= 1) {
return `接口拉到 ${fetchedCount} 个模型，但下拉里只有 ${optionCount} 项，面板没刷新到新版代码，请刷新酒馆页面后再试`;
}
return '';
}

/* ---------------- 轮次计数 / 提示节流 / 续跑决策（纯逻辑） ---------------- */

/** 同类失败提示节流时长：只防 toast 刷屏，不阻止流水线运行。 */
export const FAIL_COOLDOWN_MS = 5 * 60 * 1000;

/** 节流判断：上次提示在窗口内则本次不重复弹 toast。 */
export function isInCooldown(failedAt, now = Date.now(), cooldownMs = FAIL_COOLDOWN_MS) {
return Boolean(failedAt) && now - failedAt < cooldownMs;
}

/**
* 是否该自动跑流水线：1 轮 = 一轮 AI 回复。失败不设冷却，
* 下轮回复照常跑；失败不续跑已由 shouldContinueBacklog 保证不刷屏。
*/
export function shouldRunPipeline({ autoEnabled, running, roundsSinceRun, intervalRounds, failedAt, now = Date.now()} = {}) {
if (!autoEnabled || running) return false;
return (Number(roundsSinceRun) || 0) >= Math.max(1, Number(intervalRounds) || 2);
}

/**
* 积压续跑只允许在本次成功且增量被上限截断（还有没吃完的旧楼层）时触发；
* 失败时进度未推进，续跑必然无限重试——这是 1.1.1 刷屏 bug 的教训。
*/
export function shouldContinueBacklog(success, pending, chunkCapped) {
return success === true && pending > 0 && chunkCapped === true;
}

/** 模型请求超时：60 秒无响应就报错，不让用户对着「正在运行」干等。 */
export const MODEL_TIMEOUT_MS = 60000;

/** 把 API 错误翻译成人话。 */
export function describeApiError(error, timeoutMs = MODEL_TIMEOUT_MS) {
const msg = String(error?.message || error || '未知错误');
if (error?.code === 'timeout' || /timeout|timed out/i.test(msg)) {
const sec = Math.round((error?.timeoutMs || timeoutMs) / 1000);
return `等待模型超过${sec}秒无响应，可能是网络不通或模型太慢；积压已自动分段，若仍超时请换更快的模型`;
}
const status = error?.status || Number(msg.match(/HTTP\s+(\d{3})/)?.[1]) || 0;
if (error?.code === 'http' || status) {
const detail = String(error?.detail || msg.replace(/^HTTP\s+\d{3}[：:]?\s*/, '')).trim().slice(0, 200);
return `API 返回 HTTP ${status || '?'}${detail? '：' + detail: ''}`;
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

/** 总结阶段文本：本段楼数范围 + 分段进度，让用户看得出积压在逐段推进。 */
export function formatSummaryStage(chunk, segment = 1, remaining = 0) {
const idx = chunk?.indices || [];
const range = idx.length ? `第 ${idx[0] + 1}-${idx[idx.length - 1] + 1} 楼` : '新楼层';
const seg = remaining > 0 || segment > 1 ? `（第 ${segment} 段，本段后还剩 ${remaining} 楼）` : '';
return `总结${range}${seg}，等待模型返回`;
}

export function formatClock(at) {
const d = new Date(at);
const pad = (n) => String(n).padStart(2, '0');
return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 上次失败常驻状态行（toast 可能被错过）：直到下次成功才清除。 */
export function formatLastFailure(failure) {
if (!failure?.message) return '';
if (failure.partial) return `上次${failure.label || '操作'}部分成功（${formatClock(failure.at)}）：${failure.message}`;
return `上次${failure.label || '操作'}失败（${formatClock(failure.at)}）：${failure.message}`;
}

/** 分步报告：成功步与失败步分开说；有成功有失败=部分成功，绝不整条报失败。 */
export function composePipelineReport({ done = [], warnings = [] } = {}) {
const ok = done.filter(Boolean);
const bad = warnings.filter(Boolean);
if (!bad.length) return { level: 'success', partial: false, text: '流水线完成：' + (ok.join('，') || '已刷新') };
if (ok.length) return { level: 'warning', partial: true, text: `部分成功：${ok.join('，')}；${bad.join('；')}` };
return { level: 'error', partial: false, text: '流水线失败：' + bad.join('；') };
}


/* ---------------- 便宜模型 API ---------------- */

export const apiReady = (settings) => Boolean(normalizeApiBase(settings.apiBase) && settings.model?.trim());

export async function apiFetch(settings, path, options = {}) {
    const base = normalizeApiBase(settings.apiBase);
    const ctrl = new AbortController();
    const timeoutMs = options.timeout || MODEL_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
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

export async function callModelRaw(settings, prompt, maxTokens = 1600, signal) {
    const json = await apiFetch(settings, '/chat/completions', {
        method: 'POST',
        signal,
        body: JSON.stringify({
            model: settings.model.trim(),
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
            max_tokens: maxTokens,
        }),
    });
    return stripFences(extractContent(json));
}

export async function callModel(settings, prompt, headings, maxTokens = 1600, signal) {
    return normalizeHeaded(await callModelRaw(settings, prompt, maxTokens, signal), headings);
}

/**
 * 调模型并宽容解析标题：认出至少一段就接受，缺段用旧内容对应段补齐继续推进，不整段作废；
 * 一段都认不出才带纠正提示重试一次，仍全缺才抛错保留旧值。
 */
export async function callChecked(settings, prompt, headings, label, maxTokens, signal, onRetry, oldText = '') {
    let result = await callModel(settings, prompt, headings, maxTokens, signal);
    let repaired = mergeHeadedSections(result, oldText, headings);
    if (!repaired.ok) {
        onRetry?.();
        result = await callModel(settings, prompt
            + `\n\n注意：上次输出没有可识别的标题段落。这次必须按标题分段输出：${headings.join(' ')}`, headings, maxTokens, signal);
        repaired = mergeHeadedSections(result, oldText, headings);
    }
    if (!repaired.ok) throw new Error(`${label}没有任何可识别的标题段落，已保留原有内容`);
    return repaired.text;
}

/**
 * 总结调用（模式 B）：一次输出主线档案 + 逐楼小结两部分。
 * 档案认出至少一段就接受；逐楼小结解析不到只记空数组，绝不拖累档案推进。
 */
export async function callSummaryChecked(settings, prompt, signal, onRetry, oldArchive = '') {
    const parse = (raw) => {
        const floorAt = findFloorHeading(raw);
        const archiveRaw = floorAt >= 0 ? raw.slice(0, floorAt) : raw;
        const repaired = mergeHeadedSections(archiveRaw, oldArchive, HEADINGS);
        return { archive: repaired.ok ? repaired.text : '', ok: repaired.ok, floorSummaries: repaired.ok ? parseFloorSummaries(raw) : [] };
    };
    let result = parse(await callModelRaw(settings, prompt, 2400, signal));
    if (!result.ok) {
        onRetry?.();
        result = parse(await callModelRaw(settings, prompt
            + `\n\n注意：上次输出没有可识别的标题段落。这次必须先按标题分段输出档案：${HEADINGS.join(' ')}，再输出【逐楼小结】段。`, 2400, signal));
    }
    if (!result.ok) throw new Error('总结结果没有任何可识别的标题段落，已保留原有内容');
    return result;
}


/* ---------------- 面板模板 ---------------- */

export function buildPanelHtml(version) {
    return `
    <dialog id="stml_dialog"><div id="stml_panel">
      <div class="stml_head"><b>轻量剧情档案 v${version}</b><button id="stml_close" type="button">✕</button></div>
      <div id="stml_status" class="stml_status"></div>
      <div id="stml_history_warn" class="stml_warn" hidden>
        检测到已总结楼层被编辑或删除，档案可能与原文对不上。
        <button id="stml_reset_progress" type="button">从变动点前重新总结</button>
      </div>
      <textarea id="stml_archive" rows="12" placeholder="档案是空的。配置好便宜模型后，流水线会按轮次自动总结，也可以点「立即运行流水线」。"></textarea>
      <div class="stml_row">
        <button id="stml_run_pipeline" type="button">立即运行流水线</button>
        <button id="stml_save_archive" type="button">保存档案修改</button>
        <button id="stml_export" type="button">导出</button>
        <button id="stml_import_btn" type="button">导入</button>
        <input id="stml_import" type="file" accept=".txt,text/plain" hidden>
        <button id="stml_clear" type="button" class="stml_danger">清空本聊天档案</button>
      </div>
      <fieldset><legend>逐楼详细剧情（第二层记忆）</legend>
        <div class="stml_hint">每次总结时除主线档案外，还逐楼记详细小结，只追加不合并，细节不随楼层变多被压掉。
        注入分层：主线档案深度 2、最近约 10 条逐楼小结深度 4、更早的深度 8。升级前已总结的楼层不回补，从下次总结开始积累。</div>
        <label class="stml_check"><input id="stml_floor_book_sync" type="checkbox">同步成「前置剧情」世界书（默认开；开时关内部逐楼注入防双份）</label>
        <div id="stml_floor_book_hint" class="stml_hint"></div>
        <div id="stml_floor_hint" class="stml_hint"></div>
        <div id="stml_floor_list" class="stml_floor_list"></div>
        <div class="stml_row"><button id="stml_floor_clear" type="button" class="stml_danger">清空逐楼小结</button></div>
      </fieldset>
      <fieldset><legend>便宜模型（单独配置，不用主模型额度）</legend>
        <label>配置方案（切换源头不用反复输入）<select id="stml_profile_select"><option value="">（暂无方案）</option></select></label>
        <div class="stml_row">
          <input id="stml_profile_name" type="text" placeholder="方案名，如：中转A">
          <button id="stml_profile_save" type="button">保存方案</button>
          <button id="stml_profile_delete" type="button" class="stml_danger">删除方案</button>
        </div>
        <div class="stml_hint">填好下面的地址/Key/模型后点「保存方案」（同名覆盖）；下拉切换即填充三字段。Key 只存本地设置，不进导出档案。</div>
        <label>API 地址<input id="stml_api_base" type="text" placeholder="https://example.com/v1"></label>
        <label>API Key<input id="stml_api_key" type="password" autocomplete="off"></label>
        <label>模型（下拉选择）<select id="stml_model_select"><option value="">（先点「获取模型列表」）</option></select></label>
        <label>或手动填模型名<input id="stml_model" type="text" placeholder="便宜小模型即可"></label>
        <div class="stml_row">
          <button id="stml_fetch_models" type="button">获取模型列表</button>
          <button id="stml_test" type="button">测试连接</button>
        </div>
      </fieldset>
      <fieldset><legend>世界书接管（动态触发）</legend>
        <label class="stml_check"><input id="stml_takeover" type="checkbox">接管世界书触发（按本聊天存，默认关）</label>
        <div class="stml_hint">打开后由插件按剧情从所选世界书里选条目、按强/中/弱注入原文，并生成剧情指导。
        建议同时在酒馆里关掉这些书的原生触发（从全局/角色世界书里移除或禁用），否则同一条目可能双份注入。
        关掉接管 = 只剩档案注入，触发与指导都不注入。</div>
        <div class="stml_hint">勾选要接管的世界书（可多选）：</div>
        <div id="stml_world_list" class="stml_world_list">正在读取世界书列表…</div>
        <div class="stml_row">
          <input id="stml_world_manual" type="text" placeholder="列表里没有？手动输入世界书名">
          <button id="stml_world_add" type="button">添加</button>
          <button id="stml_world_refresh" type="button">刷新列表</button>
          <button id="stml_rebuild_index" type="button">重建索引</button>
        </div>
        <div id="stml_index_hint" class="stml_hint"></div>
        <div id="stml_trigger_summary" class="stml_trigger_summary"></div>
        <div id="stml_index_list" class="stml_index_list"></div>
        <div class="stml_hint">在索引列表里手动改权重立即注入生效；下次流水线自动选择会覆盖手动改动。</div>
        <div id="stml_legacy_digest" class="stml_hint" hidden>检测到旧版（1.1）世界书提要数据：已保留但不再使用，动态触发直接读世界书原文。</div>
        <label>剧情指导<textarea id="stml_guidance" rows="5" placeholder="流水线在接管开启时自动生成；可编辑，删除后本轮不再注入（下次流水线会重新生成）。"></textarea></label>
        <div class="stml_row">
          <button id="stml_save_guidance" type="button">保存指导修改</button>
          <button id="stml_delete_guidance" type="button" class="stml_danger">删除指导</button>
        </div>
      </fieldset>
      <fieldset><legend>流水线设置</legend>
        <label class="stml_check"><input id="stml_auto" type="checkbox">自动运行流水线</label>
        <label class="stml_check"><input id="stml_scroll_top_toggle" type="checkbox">显示「回本轮回复顶部」悬浮钮（可拖动，点一下回本轮回复顶部）</label>
        <div class="stml_row"><button id="stml_scroll_top_reset" type="button">重置按钮位置</button></div>
        <div class="stml_radio_row">每几轮运行一次：
          <label><input type="radio" name="stml_interval_choice" value="1">1轮</label>
          <label><input type="radio" name="stml_interval_choice" value="2">2轮</label>
          <label><input type="radio" name="stml_interval_choice" value="3">3轮</label>
          <label><input type="radio" name="stml_interval_choice" value="custom">自定义</label>
          <input id="stml_interval_custom" type="number" min="1" max="100"> 轮
        </div>
        <div class="stml_hint">1 轮 = 一轮 AI 回复（你发一句、AI 回一句算 1 轮），和旧版「每几楼」不同；旧设置大于 3 楼已自动重置为 2 轮。</div>
        <div class="stml_radio_row">调用模式：
          <label><input type="radio" name="stml_pipeline_mode" value="A">A 一次调用全干（省钱）</label>
          <label><input type="radio" name="stml_pipeline_mode" value="B">B 两次调用（先总结再选条目+指导，默认更稳）</label>
        </div>
        <label>单段总结上限（字）<input id="stml_chunk_chars" type="number" min="800" max="60000" step="500"></label>
        <div class="stml_hint" id="stml_chunk_hint">模型吃得下就一次多吃、少调用省用量；输入超限会自动降档重试（设定→6000→3000→1500→800），并记住这个模型能吃下的档位，下次直接用那一档。小上限免费模型（如约 3000 字）会自动降到能用的档，不用手动改。</div>
        <label>常驻条目权重
          <select id="stml_constant_weight">
            <option value="strong">强</option><option value="medium">中</option>
            <option value="weak">弱</option><option value="none">不强制</option>
          </select>
        </label>
        <label class="stml_check"><input id="stml_inject" type="checkbox">注入档案到上下文</label>
        <label>档案注入深度<input id="stml_depth" type="number" min="0" max="50"></label>
        <label>指导与强触发注入深度（中/弱自动更深）<input id="stml_guidance_depth" type="number" min="0" max="50"></label>
        <label class="stml_check"><input id="stml_floor_inject" type="checkbox">注入逐楼小结（最近深度4 / 更早深度8）</label>
        <label>逐楼小结注入上限（字）<input id="stml_floor_chars" type="number" min="500" max="60000" step="500"></label>
        <div class="stml_hint">逐楼小结越攒越多，注入超上限时从最旧的开始丢注入（存储不删，面板里还在）；调大上限注入更多、更费 token。</div>
        <label class="stml_check"><input id="stml_hide" type="checkbox">隐藏已总结的旧楼层（省 token）</label>
        <label>保留最近几楼原文<input id="stml_keep" type="number" min="0" max="200"></label>
      </fieldset>
    </div></dialog>`;
}
