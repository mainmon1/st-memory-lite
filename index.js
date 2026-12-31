/**
* ST Memory Lite — 轻量剧情档案 + 动态世界书触发（1.2.6）
* 后台流水线：AI 回复后按轮次自动运行，做三件事——总结档案、
* 从接管的世界书索引里选本轮触发条目（强/中/弱）、生成剧情指导。
* 全部走单独配置的便宜模型；未配置时绝不使用当前聊天模型。
*/

export const EXT_ID = 'st-memory-lite';
export const VERSION = '1.2.6';
const META_KEY = 'st_memory_lite';
const HIDE_MARKER = '__st_memory_lite_hidden';
export const HEADINGS = ['【当前剧情】', '【关键事件链】', '【人物关系】', '【内心状态】', '【心理变化及原因】', '【未决事项】'];
export const GUIDANCE_HEADINGS = ['【接下来往哪走】', '【不能怎么写】', '【突出什么】'];
export const TRIGGER_HEADING = '【触发条目】';
export const GUIDANCE_KEY = EXT_ID + '_guidance';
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
summaryChunkChars: 12000, // 单段总结总输入上限（字）：模型吃得下就一次多吃，超限自动降档
learnedChunkLimits: {}, // 按模型名记上次成功档位，下次直接用该档不再先撞 400
};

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
s.learnedChunkLimits = sanitizeLearnedChunkLimits(s.learnedChunkLimits);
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

const isCountable = (m) => Boolean(m) &&!(m.is_system &&!m.extra?.[HIDE_MARKER]);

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
lines.push(`${m.is_user? '用户': (m.name || '角色')}：${body.slice(0, take)}${note}`);
nextPartial = { index: i, offset: offset + take };
break;
}
indices.push(i);
lastIndex = i;
chars += body.length;
lines.push(`${m.is_user? '用户': (m.name || '角色')}：${body}`);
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
oldArchive?.trim()? oldArchive.trim(): '（空，这是第一次总结）',
'',
'新对话：',
newText,
].join('\n');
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
const archiveEnd = [trigAt, gAt].filter((i) => i > aAt).sort((x, y) => x - y)[0] ?? t.length;
const rawArchive = aAt >= 0 ? t.slice(aAt, archiveEnd).trim() : '';
const repaired = repairArchive(rawArchive, oldArchive);
const rest = t.slice(Math.min(...[trigAt, gAt].filter((i) => i >= 0), t.length));
const sel = parseSelectionOutput(rest, validIds, oldGuidance);
return { archive: repaired.ok ? repaired.text : '', archiveOk: repaired.ok, archiveMissing: repaired.missing, archiveFilled: repaired.filledFromOld, ...sel };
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
'档案之后一行：【触发条目】编号:强 编号:中 编号:弱（例：【触发条目】3:强 7:中 12:弱）',
'最后按顺序输出三栏指导，标题一字不差：' + GUIDANCE_HEADINGS.join(' '),
'',
'档案规则：没变化的段落原样保留；总长约1500字以内；不许脑补，内心状态只记有依据的，没有写「未明示」；',
'区分主观认知（某人以为）与客观事实（实际发生）；【未决事项】记伏笔、秘密、误会、未兑现的承诺。',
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
return `上次${failure.label || '操作'}失败（${formatClock(failure.at)}）：${failure.message}`;
}

/* ---------------- ST 宿主接触面 ---------------- */

const getContext = () => { try { return globalThis.SillyTavern?.getContext?.() || null; } catch { return null; } };
const toast = (type, msg) => {
    const t = globalThis.toastr;
    if (t?.[type]) t[type](msg, '剧情档案'); else console.log('[st-memory-lite]', msg);
};

let settings = { ...DEFAULT_SETTINGS };
let pipelineRunning = false;
let indexBuilding = false;
let warnedNoConfig = false;
let warnedHistory = false;
let pipelineCtrl = null;
let indexCtrl = null;
const failToastAt = new Map();
/** 运行中任务 kind -> {stage, startedAt}，流水线/建索引/测试分别显示。 */
const activities = new Map();
let statusTimer = null;
let lastFailure = null; // {kind, label, message, at}
/** 世界书索引只留内存（含原文）；标签缓存和触发选择存 chatMetadata。 */
let worldIndex = [];
let indexBooksKey = '';

function ensureStatusTimer() {
    if (statusTimer || !activities.size) return;
    statusTimer = setInterval(() => {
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
    if (saved && typeof saved === 'object') settings = migrateSettings(saved);
    else {
        try { settings = migrateSettings(JSON.parse(localStorage.getItem(EXT_ID) || '{}')); }
        catch { settings = migrateSettings({}); }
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

/** 当前聊天的状态；新聊天天然空白。旧 worldDigest/guidanceEnabled 保留不报错。 */
function getState() {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return null;
    const s = ctx.chatMetadata[META_KEY];
    if (!s || typeof s !== 'object') {
        ctx.chatMetadata[META_KEY] = { archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0 };
    }
    const st = ctx.chatMetadata[META_KEY];
    if (!Array.isArray(st.fingerprints)) st.fingerprints = [];
    if (!Array.isArray(st.worldBooks)) st.worldBooks = [];
    if (typeof st.worldDigest !== 'string') st.worldDigest = ''; // 1.1 旧提要，1.2 不再使用
    if (typeof st.guidance !== 'string') st.guidance = '';
    if (!Array.isArray(st.triggers)) st.triggers = [];
    if (!st.tagCache || typeof st.tagCache !== 'object') st.tagCache = {};
    if (typeof st.roundsSinceRun !== 'number') st.roundsSinceRun = 0;
    if (!st.partial || typeof st.partial !== 'object' || typeof st.partial.index !== 'number') st.partial = null;
    if (typeof st.takeoverEnabled !== 'boolean') {
        // 旧版开过剧情指导的聊天，迁移为接管开；新聊天默认关
        st.takeoverEnabled = st.guidanceEnabled === true;
    }
    return st;
}

async function saveState() {
    const ctx = getContext();
    try {
        if (typeof ctx?.saveMetadata === 'function') await ctx.saveMetadata();
        else await ctx?.saveChat?.();
    } catch (e) { console.warn('[st-memory-lite] 保存状态失败', e); }
}

const clampDepth = (v) => Math.max(0, Math.min(50, Number(v) || 0));

function refreshInjection() {
    const ctx = getContext();
    if (typeof ctx?.setExtensionPrompt !== 'function') return;
    const st = getState();
    const archive = settings.injectEnabled ? (st?.archive || '').trim() : '';
    const text = archive
        ? '以下是本故事的剧情档案（此前剧情的总结），请据此保持人物、关系与心理状态连贯；与最近原文冲突时以原文为准。\n' + archive
        : '';
    // position 1 = IN_CHAT 按深度插入，role 0 = SYSTEM
    ctx.setExtensionPrompt(EXT_ID, text, 1, clampDepth(settings.injectDepth), false, 0);
    // 接管总开关关 = 只剩档案：指导与触发都不注入
    const takeover = Boolean(st?.takeoverEnabled);
    ctx.setExtensionPrompt(GUIDANCE_KEY, takeover ? buildGuidanceInjection(st.guidance) : '',
        1, clampDepth(settings.guidanceDepth), false, 0);
    const inj = takeover ? buildTriggerInjection(worldIndex, st.triggers) : { strong: '', medium: '', weak: '' };
    // 强深度浅（贴近最新消息、影响大），中/弱依次加深
    const base = clampDepth(settings.guidanceDepth);
    ctx.setExtensionPrompt(TRIGGER_KEYS.strong, inj.strong, 1, base, false, 0);
    ctx.setExtensionPrompt(TRIGGER_KEYS.medium, inj.medium, 1, clampDepth(base + 2), false, 0);
    ctx.setExtensionPrompt(TRIGGER_KEYS.weak, inj.weak, 1, clampDepth(base + 4), false, 0);
}

/* ---------------- 便宜模型 API ---------------- */

const apiReady = () => Boolean(normalizeApiBase(settings.apiBase) && settings.model?.trim());

async function apiFetch(path, options = {}) {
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

async function callModelRaw(prompt, maxTokens = 1600, signal) {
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
    return stripFences(extractContent(json));
}

async function callModel(prompt, headings, maxTokens = 1600, signal) {
    return normalizeHeaded(await callModelRaw(prompt, maxTokens, signal), headings);
}

/**
 * 调模型并宽容解析标题：认出至少一段就接受，缺段用旧内容对应段补齐继续推进，不整段作废；
 * 一段都认不出才带纠正提示重试一次，仍全缺才抛错保留旧值。
 */
async function callChecked(prompt, headings, label, maxTokens, signal, onRetry, oldText = '') {
    let result = await callModel(prompt, headings, maxTokens, signal);
    let repaired = mergeHeadedSections(result, oldText, headings);
    if (!repaired.ok) {
        onRetry?.();
        result = await callModel(prompt
            + `\n\n注意：上次输出没有可识别的标题段落。这次必须按标题分段输出：${headings.join(' ')}`, headings, maxTokens, signal);
        repaired = mergeHeadedSections(result, oldText, headings);
    }
    if (!repaired.ok) throw new Error(`${label}没有任何可识别的标题段落，已保留原有内容`);
    return repaired.text;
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

/* ---------------- 世界书读取 / 索引构建 ---------------- */

/**
 * 列出酒馆已有世界书名。优先 getContext().getWorldInfoNames()（ST 1.18+），
 * 其次 context 数组字段，最后读世界书下拉框 DOM；都取不到返回空数组，面板允许手动输入。
 */
async function listWorldBookNames() {
    const ctx = getContext();
    // getWorldInfoNames 读的是内存缓存，新建/导入的世界书要先刷新列表才出现（真机实测）
    try { if (typeof ctx?.updateWorldInfoList === 'function') await ctx.updateWorldInfoList(); } catch { /* 刷新失败用缓存 */ }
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

const booksKeyOf = (st) => JSON.stringify(st?.worldBooks || []);

/**
 * 确保内存索引可用：选书变了或 force 时重读世界书建本地索引；
 * 条目 > TAG_THRESHOLD 且允许打标签时，给没缓存标签（按条目指纹）的条目
 * 分块打标签，改过的条目指纹变了自然重打。打标签失败不抛错，降级用本地目录。
 * 返回 {index, tagError}；读世界书失败抛错，调用方决定降级还是报错。
 */
async function ensureIndex({ tag = false, force = false, ctrl = null, kind = 'index' } = {}) {
    const st = getState();
    if (!st) return { index: [], tagError: '' };
    const key = booksKeyOf(st);
    if (force || key !== indexBooksKey || !worldIndex.length) {
        const books = [];
        for (let i = 0; i < st.worldBooks.length; i++) {
            const name = st.worldBooks[i];
            if (ctrl?.signal?.aborted) throw new DOMException('已取消', 'AbortError');
            setActivity(kind, `建索引：读取世界书《${name}》（${i + 1}/${st.worldBooks.length}）`);
            books.push({ name, entries: await loadWorldBookEntries(name) });
        }
        worldIndex = buildWorldIndex(books);
        indexBooksKey = key;
        renderIndexList(true);
    }
    let tagError = '';
    const needTag = worldIndex.filter((e) => !st.tagCache[e.fingerprint]);
    if (tag && worldIndex.length > TAG_THRESHOLD && needTag.length && apiReady()) {
        const blocks = formatTagBlocks(needTag);
        const chunks = chunkBlocks(blocks, 10000);
        const validIds = new Set(needTag.map((e) => e.id));
        let tagged = 0;
        for (let i = 0; i < chunks.length; i++) {
            if (ctrl?.signal?.aborted) throw new DOMException('已取消', 'AbortError');
            setActivity(kind, `打标签 ${i + 1}/${chunks.length}，等待模型返回`);
            try {
                const parsed = parseTagLines(await callModelRaw(buildTagPrompt(chunks[i]), 1500, ctrl?.signal), validIds);
                for (const e of needTag) {
                    if (parsed[e.id] && !st.tagCache[e.fingerprint]) {
                        st.tagCache[e.fingerprint] = parsed[e.id];
                        tagged++;
                    }
                }
            } catch (e) {
                if (isAbortError(e, ctrl)) throw e;
                tagError = describeApiError(e); // 降级：已打的保留，没打的用本地目录，不再逐块重试
                break;
            }
        }
        if (tagged) {
            setActivity(kind, '保存索引标签中');
            await saveState();
            renderIndexList(true);
        }
    }
    return { index: worldIndex, tagError };
}

/** 选书/打开接管/手动重建时建索引；接管关时只建本地索引预览，不花模型钱打标签。 */
async function buildIndexOnly({ manual = false } = {}) {
    if (indexBuilding || pipelineRunning) { if (manual) toast('info', '正在忙，稍等'); return false; }
    const st = getState();
    if (!st) return false;
    if (!st.worldBooks.length) {
        if (manual) toast('warning', '先勾选至少一本世界书');
        worldIndex = []; indexBooksKey = booksKeyOf(st); renderIndexList(true);
        return false;
    }
    indexBuilding = true;
    indexCtrl = new AbortController();
    const ctrl = indexCtrl;
    setActivity('index', '建索引');
    try {
        const { index, tagError } = await ensureIndex({ tag: st.takeoverEnabled, force: manual, ctrl, kind: 'index' });
        refreshInjection();
        if (tagError) {
            noteFailure('index', '打标签', tagError + '（已降级用本地目录）');
            failToast('index', 'warning', '打标签失败，已降级用本地目录，不会自动重试：' + tagError);
        } else {
            clearFailure('index');
            failToastAt.delete('index');
        }
        const tagged = index.filter((e) => st.tagCache[e.fingerprint]).length;
        toast('success', `索引已建：${st.worldBooks.length} 本书共 ${index.length} 条${index.length > TAG_THRESHOLD ? `，已打标签 ${tagged} 条` : ''}`);
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            noteFailure('index', '建索引', '已取消');
            toast('info', '建索引已取消');
        } else {
            const msg = describeApiError(e);
            noteFailure('index', '建索引', msg);
            failToast('index', 'error', '建索引失败，不会自动重试：' + msg);
        }
        return false;
    } finally {
        indexBuilding = false;
        if (indexCtrl === ctrl) indexCtrl = null;
        clearActivity('index');
    }
}

/** 启动/切聊天/开面板时静默补本地索引（不打标签不花钱），让触发注入和索引列表可用。 */
async function ensureLocalIndexQuiet() {
    const st = getState();
    if (!st?.takeoverEnabled || !st.worldBooks.length || pipelineRunning || indexBuilding) return;
    if (worldIndex.length && indexBooksKey === booksKeyOf(st)) return;
    indexBuilding = true;
    try {
        await ensureIndex({ tag: false, kind: 'index' });
        refreshInjection();
        renderPanel();
    } catch (e) {
        console.warn('[st-memory-lite] 本地索引加载失败', e);
    } finally {
        indexBuilding = false;
        clearActivity('index');
    }
}

/* ---------------- 流水线 ---------------- */

/** 把解析合格的触发/指导写进状态；不合格的部分保留旧值。返回接受情况。 */
function applySelection(st, parsed, index) {
    const accepted = { triggers: false, guidance: false };
    if (parsed.triggersOk) {
        st.triggers = enrichTriggers(applyConstantTriggers(parsed.triggers, index, settings.constantWeight), index);
        accepted.triggers = true;
    }
    if (parsed.guidanceOk) {
        st.guidance = parsed.guidance;
        accepted.guidance = true;
    }
    return accepted;
}

/**
* 自适应总结调用：总输入（档案+模板+新对话）从设定上限起降级（默认 12000→6000→3000→1500→800）。
* 起始档优先用该模型上次成功档位，避免每次先撞 400；成功后把档位按模型名持久化。
* 每档按预算重选 chunk（单楼超长截断+partial 续吃）；token 超限才降级，其他错误直接抛。
*/
async function adaptiveSummaryCall({ chat, st, overheadChars, call, onChunk }) {
    let limit = effectiveChunkLimit(settings);
    for (;;) {
        const chunk = selectIncremental(chat, st.summarizedUpTo, {
            maxChars: chunkCharsForBudget(limit, overheadChars), partial: st.partial,
        });
        onChunk?.(chunk, limit);
        try {
            const value = await call(chunk);
            const modelName = settings.model?.trim();
            if (modelName && settings.learnedChunkLimits[modelName] !== limit) {
                settings.learnedChunkLimits = { ...settings.learnedChunkLimits, [modelName]: limit };
                saveSettings();
            }
            return { value, chunk };
        } catch (e) {
            // 按实际输入长度降档：实际只有 5238 字时从 12000 直接降到 3000，不在 6000 档原样重发浪费一次调用
            const actual = overheadChars + chunk.text.length;
            const next = isTokenLimitError(e) ? nextAdaptiveChars(Math.min(limit, actual), settings.summaryChunkChars) : 0;
            if (!next) throw e;
            limit = next;
            setActivity('pipeline', `输入超限，缩小到 ${limit} 字重试`);
        }
    }
}

/**
 * 后台流水线：总结档案 + 选触发条目 + 剧情指导。
 * 模式 B（默认）：先总结并落盘，再选条目+指导——第二步失败档案也已更新，触发/指导沿用旧值。
 * 模式 A：一次调用全干；档案不合格重试一次仍不合格则全保留不推进，
 * 档案合格则接受档案，触发/指导哪部分合格接受哪部分，不合格沿用旧值。
 * 接管关或没选书：只总结。无新楼层但接管开：只重选条目+指导。
 * 失败/取消不设冷却、轮次不清零、绝不自动续跑；下轮回复照常自动跑。
 */
async function runPipeline({ manual = false, continuation = false, segment = 1 } = {}) {
    if (pipelineRunning || indexBuilding) { if (manual) toast('info', '流水线正在运行，稍等'); return false; }
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return false;
    if (!apiReady()) {
        if (manual || !warnedNoConfig) toast('warning', '还没配置便宜模型：打开剧情档案面板填 API 地址和模型（不会使用当前聊天模型）');
        warnedNoConfig = true;
        return false;
    }
    const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
    if (changedAt >= 0) {
        if (manual || !warnedHistory) toast('warning', `检测到第 ${changedAt + 1} 楼起历史有变动，请在面板里重置进度后重新运行`);
        warnedHistory = true;
        renderPanel();
        return false;
    }
    let chunk = selectIncremental(chat, st.summarizedUpTo, { maxChars: chunkCharsForBudget(effectiveChunkLimit(settings), 0), partial: st.partial });
    if (!chunk.text && chunk.indices.length) {
        // 新楼层全是空内容：没什么可总结，直接推进进度，免得反复处理
        st.summarizedUpTo = chunk.lastIndex;
        for (let i = 0; i <= chunk.lastIndex; i++) {
            st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
        }
        st.partial = null;
        saveState();
    }
    const takeover = st.takeoverEnabled && st.worldBooks.length > 0;
    if (!chunk.text && !takeover) {
        if (manual) toast('info', st.takeoverEnabled ? '没有新楼层，且还没选世界书' : '没有新楼层需要总结');
        return false;
    }

    pipelineRunning = true;
    pipelineCtrl = new AbortController();
    const ctrl = pipelineCtrl;
    const chatRef = chat;
    const metaRef = ctx.chatMetadata;
    const roundsAtStart = continuation ? 0 : st.roundsSinceRun;
    const pendingBefore = pendingCount(chat, st.summarizedUpTo);
    let chunkCapped = pendingBefore > chunk.indices.length || Boolean(chunk.nextPartial);
    let success = false;
    let archiveUpdated = false;
    try {
        // 1. 索引（接管时）：读不到书/打标签失败都降级，不阻塞总结
        let index = [];
        let indexOk = false;
        if (takeover) {
            try {
                const r = await ensureIndex({ tag: true, ctrl, kind: 'pipeline' });
                index = r.index;
                indexOk = index.length > 0;
                if (!indexOk) {
                    noteFailure('index', '建索引', '所选世界书没有可用条目（可能全被禁用或内容为空）');
                } else if (r.tagError) {
                    noteFailure('index', '打标签', r.tagError + '（已降级用本地目录选条目）');
                    failToast('index', 'warning', '打标签失败，已降级用本地目录选条目：' + r.tagError);
                } else {
                    clearFailure('index');
                    failToastAt.delete('index');
                }
            } catch (e) {
                if (isAbortError(e, ctrl)) throw e;
                const msg = describeApiError(e);
                noteFailure('index', '建索引', msg + '（本轮只总结，触发沿用上一轮）');
                failToast('index', 'warning', '建索引失败，本轮只总结，触发沿用上一轮：' + msg);
            }
        }
        const doSelect = takeover && indexOk;
        const validIds = index.map((e) => e.id);
        let partialWarning = '';

        if (doSelect && chunk.text && settings.pipelineMode === 'A') {
            // 模式 A：一次调用全干（总输入自适应降级）
            const catalog = formatCatalog(index, st.tagCache);
            const overhead = buildCombinedPrompt({ catalog, oldArchive: st.archive, newText: '' }).length;
            const adapted = await adaptiveSummaryCall({
                chat, st, overheadChars: overhead,
                onChunk: (c) => { chunk = c; chunkCapped = pendingBefore > c.indices.length || Boolean(c.nextPartial); },
                call: async (c) => {
                    setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '（模式A含选条目+指导）');
                    const prompt = buildCombinedPrompt({ catalog, oldArchive: st.archive, newText: c.text });
                    let p = parseCombinedOutput(await callModelRaw(prompt, 2400, ctrl.signal), validIds, st.archive, st.guidance);
                    if (!p.archiveOk) {
                        setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '，档案部分不合格重新等待');
                        p = parseCombinedOutput(await callModelRaw(prompt
                            + '\n\n注意：上次输出档案部分缺少必需标题。这次必须完整输出六个档案标题、【触发条目】行和三栏指导。',
                            2400, ctrl.signal), validIds, st.archive, st.guidance);
                    }
                    return p;
                },
            });
            chunk = adapted.chunk;
            let parsed = adapted.value;
            if (!parsed.archiveOk) throw new Error('总结结果没有任何可识别的档案段落，已保留原有档案和进度');
            if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
            st.archive = parsed.archive;
            archiveUpdated = true;
            const accepted = applySelection(st, parsed, index);
            if (!accepted.triggers || !accepted.guidance) {
                partialWarning = '档案已更新，但' + (!accepted.triggers && !accepted.guidance
                    ? '触发清单和指导都不合格，已沿用上一轮'
                    : !accepted.triggers ? '触发清单无有效编号，已沿用上一轮触发' : '指导不合格，已沿用上一轮指导');
            }
        } else {
            // 模式 B / 只总结 / 无新楼层只重选：先总结落盘，再选条目+指导
            if (chunk.text) {
                const overhead = buildPrompt(st.archive, '').length;
                const adapted = await adaptiveSummaryCall({
                    chat, st, overheadChars: overhead,
                    onChunk: (c) => { chunk = c; chunkCapped = pendingBefore > c.indices.length || Boolean(c.nextPartial); },
                    call: (c) => {
                        setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)));
                        return callChecked(buildPrompt(st.archive, c.text), HEADINGS, '总结结果', undefined, ctrl.signal,
                            () => setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '，无可识别段落重新等待'),
                            st.archive);
                    },
                });
                chunk = adapted.chunk;
                const result = adapted.value;
                if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
                st.archive = result;
                archiveUpdated = true;
                // 先推进进度落盘：后面选条目失败/取消，档案也不丢
                st.summarizedUpTo = chunk.lastIndex;
                st.partial = chunk.nextPartial;
                for (let i = 0; i <= chunk.lastIndex; i++) {
                    st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
                }
                st.updatedAt = Date.now();
                warnedHistory = false;
                setActivity('pipeline', '保存档案中');
                await saveState();
                refreshInjection();
                applyHide();
            }
            if (doSelect) {
                setActivity('pipeline', '选条目+指导，等待模型返回');
                const prompt = buildSelectionPrompt({
                    catalog: formatCatalog(index, st.tagCache),
                    archive: st.archive,
                    recentText: recentCleanText(chat, 6),
                });
                let parsed = parseSelectionOutput(await callModelRaw(prompt, 800, ctrl.signal), validIds, st.guidance);
                if (!parsed.triggersOk && !parsed.guidanceOk) {
                    setActivity('pipeline', '触发清单和指导都不合格，重新等待模型返回');
                    parsed = parseSelectionOutput(await callModelRaw(prompt
                        + '\n\n注意：上次输出格式不合格。第一行必须是【触发条目】编号:强 编号:中 …，然后是三栏指导标题。',
                        800, ctrl.signal), validIds, st.guidance);
                }
                if (getContext()?.chatMetadata !== metaRef) return false;
                if (!parsed.triggersOk && !parsed.guidanceOk) {
                    // 沿用上一轮触发与指导；按失败处理，下轮回复再试
                    throw new Error('选条目结果无有效编号且指导不合格，已沿用上一轮触发与指导');
                }
                const accepted = applySelection(st, parsed, index);
                if (!accepted.triggers || !accepted.guidance) {
                    partialWarning = !accepted.triggers
                        ? '触发清单无有效编号，已沿用上一轮触发（指导已更新）'
                        : '指导不合格，已沿用上一轮指导（触发已更新）';
                }
            }
        }

        if (archiveUpdated && settings.pipelineMode === 'A' && doSelect && chunk.text) {
            st.summarizedUpTo = chunk.lastIndex;
            st.partial = chunk.nextPartial;
            for (let i = 0; i <= chunk.lastIndex; i++) {
                st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
            }
            st.updatedAt = Date.now();
            warnedHistory = false;
        }
        st.roundsSinceRun = Math.max(0, st.roundsSinceRun - roundsAtStart);
        setActivity('pipeline', '保存中');
        await saveState();
        refreshInjection();
        applyHide();
        success = true;
        clearFailure('pipeline');
        failToastAt.delete('pipeline');
        const parts = [];
        if (archiveUpdated) parts.push(chunk.nextPartial ? `档案更新到第 ${chunk.nextPartial.index + 1} 楼（本楼分段中）` : `档案更新到第 ${chunk.lastIndex + 1} 楼`);
        if (doSelect) parts.push(`本轮触发 ${resolveTriggers(index, st.triggers).length} 条`);
        toast('success', '流水线完成：' + (parts.join('，') || '已刷新'));
        if (partialWarning) {
            noteFailure('pipeline', '流水线', partialWarning);
            failToast('pipeline-partial', 'warning', partialWarning);
        }
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            const msg = archiveUpdated ? '已取消（档案已更新，触发与指导沿用上一轮）' : '已取消，档案和进度未改动';
            noteFailure('pipeline', '流水线', msg);
            toast('info', '流水线' + msg);
        } else {
            const msg = describeApiError(e);
            noteFailure('pipeline', '流水线', msg);
            failToast('pipeline', 'error',
                `流水线失败${archiveUpdated ? '（档案已更新）' : '，进度未推进'}，下轮回复会自动再试（也可手动点「立即运行流水线」）：` + msg);
        }
        return false;
    } finally {
        pipelineRunning = false;
        if (pipelineCtrl === ctrl) pipelineCtrl = null;
        clearActivity('pipeline');
        renderPanel();
        // 积压续跑只在本次成功且增量被截断时触发；失败绝不续跑
        const pending = pendingCount(getContext()?.chat || [], getState()?.summarizedUpTo ?? -1);
        if (archiveUpdated && shouldContinueBacklog(success, Math.max(pending, chunk.nextPartial ? 1 : 0), chunkCapped)) {
            setTimeout(() => runPipeline({ continuation: true, segment: segment + 1 }), 500);
        }
    }
}

/** AI 回复一轮：轮次 +1，够间隔就自动跑流水线（失败无冷却）。 */
function onAiReply(mesId) {
    const st = getState();
    const chat = getContext()?.chat;
    if (!st || !Array.isArray(chat)) return;
    const m = typeof mesId === 'number' ? chat[mesId] : null;
    if (m && (m.is_user || m.is_system)) return; // 只数 AI 回复轮次
    st.roundsSinceRun += 1;
    saveState(); // 轮次计数落盘，刷新页面不清零
    refreshInjection();
    if (shouldRunPipeline({
        autoEnabled: settings.autoEnabled, running: pipelineRunning || indexBuilding,
        roundsSinceRun: st.roundsSinceRun, intervalRounds: settings.intervalRounds,
    })) runPipeline();
    renderPanel();
}

/* ---------------- 面板 ---------------- */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function panelHtml() {
    return `
    <dialog id="stml_dialog"><div id="stml_panel">
      <div class="stml_head"><b>轻量剧情档案 v${VERSION}</b><button id="stml_close" type="button">✕</button></div>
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
      <fieldset><legend>便宜模型（单独配置，不用主模型额度）</legend>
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
        <label class="stml_check"><input id="stml_hide" type="checkbox">隐藏已总结的旧楼层（省 token）</label>
        <label>保留最近几楼原文<input id="stml_keep" type="number" min="0" max="200"></label>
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
    const trig = st ? resolveTriggers(worldIndex, st.triggers).length : 0;
    lines.push(`已总结到第 ${(st?.summarizedUpTo ?? -1) + 1} 楼 · 待总结 ${pending} 楼 · `
        + `已过 ${st?.roundsSinceRun ?? 0}/${settings.intervalRounds} 轮 · 模式${settings.pipelineMode} · `
        + `接管${st?.takeoverEnabled ? `开（本轮触发 ${trig} 条）` : '关'} · 单段上限 ${effectiveChunkLimit(settings)} 字${apiReady() ? '' : ' · 未配置便宜模型'}`);
    return lines.join('\n');
}

function updateStatusLine() {
    const el = $('#stml_status');
    if (el) el.textContent = statusText();
}

function triggerSummaryText() {
    const st = getState();
    if (!st?.takeoverEnabled) return '接管未开启：只注入档案。';
    const resolved = resolveTriggers(worldIndex, st.triggers);
    if (!resolved.length) {
        return st.triggers.length
            ? '本轮触发：索引未加载，注入暂不可用（点「重建索引」或等下次流水线）。'
            : '本轮触发：无（等流水线选条目，或在下面索引里手动选）。';
    }
    return '本轮触发：' + resolved.map((t) => `${t.id}:${WEIGHT_LABEL[t.weight]}（${t.entry.title}）`).join(' ');
}

let indexListSignature = '';

/** 索引列表：编号 标题 类型/常驻 长度 本轮权重下拉。签名没变不重渲染，防丢焦点。 */
function renderIndexList(force = false) {
    const box = $('#stml_index_list');
    if (!box) return;
    const st = getState();
    const signature = JSON.stringify([
        indexBooksKey, worldIndex.map((e) => e.fingerprint),
        worldIndex.filter((e) => st?.tagCache[e.fingerprint]).length,
        Boolean(st?.takeoverEnabled),
    ]);
    const hint = $('#stml_index_hint');
    if (hint) {
        if (!st?.worldBooks.length) hint.textContent = '还没选世界书。';
        else if (!worldIndex.length) hint.textContent = st.takeoverEnabled
            ? '索引还没建：打开接管/选书后会自动建，也可以点「重建索引」。'
            : '接管未开启：打开接管后自动建索引（选书后也可点「重建索引」预览本地目录）。';
        else {
            const tagged = worldIndex.filter((e) => st.tagCache[e.fingerprint]).length;
            hint.textContent = `索引共 ${worldIndex.length} 条`
                + (worldIndex.length > TAG_THRESHOLD
                    ? (apiReady() ? `，已打标签 ${tagged} 条（按条目指纹缓存，改了才重打）` : '，未配置模型只建本地索引、不打标签')
                    : `（不超过 ${TAG_THRESHOLD} 条，只用本地目录不打标签）`);
        }
    }
    if (!force && signature === indexListSignature) { syncTriggerSelects(); return; }
    indexListSignature = signature;
    if (!worldIndex.length) { box.innerHTML = ''; return; }
    const resolved = new Map(resolveTriggers(worldIndex, st?.triggers || []).map((t) => [t.id, t.weight]));
    const disabled = st?.takeoverEnabled ? '' : 'disabled';
    box.innerHTML = worldIndex.map((e) => {
        const tag = st?.tagCache[e.fingerprint];
        const meta = [e.constant ? '常驻' : '', tag ? `类型:${tag.type}` : '', `${e.length}字`].filter(Boolean).join(' · ');
        const cur = resolved.get(e.id) || '';
        return `<div class="stml_index_row">
          <span class="stml_index_main">#${e.id} ${esc(e.title)} <span class="stml_hint">《${esc(e.book)}》 ${esc(meta)}</span></span>
          <select data-trigger-id="${e.id}" ${disabled} title="本轮权重">
            <option value="" ${cur === '' ? 'selected' : ''}>不触发</option>
            ${WEIGHTS.map((w) => `<option value="${w}" ${cur === w ? 'selected' : ''}>${WEIGHT_LABEL[w]}</option>`).join('')}
          </select>
        </div>`;
    }).join('');
    box.querySelectorAll('select[data-trigger-id]').forEach((sel) => {
        sel.addEventListener('change', async () => {
            const state = getState();
            const entry = worldIndex.find((e) => e.id === Number(sel.dataset.triggerId));
            if (!state || !entry) return;
            state.triggers = state.triggers.filter((t) => !(t.book === entry.book && String(t.uid) === String(entry.uid)));
            if (sel.value) {
                state.triggers.push({ id: entry.id, weight: sel.value, book: entry.book, uid: entry.uid, fp: entry.fingerprint });
            }
            await saveState();
            refreshInjection(); // 手动改动立即注入生效
            renderPanel();
        });
    });
}

/** 触发变化时同步下拉值（不整表重渲染）；正在操作的下拉不动。 */
function syncTriggerSelects() {
    const box = $('#stml_index_list');
    if (!box) return;
    const st = getState();
    const resolved = new Map(resolveTriggers(worldIndex, st?.triggers || []).map((t) => [t.id, t.weight]));
    box.querySelectorAll('select[data-trigger-id]').forEach((sel) => {
        if (document.activeElement === sel) return;
        sel.value = resolved.get(Number(sel.dataset.triggerId)) || '';
        sel.disabled = !st?.takeoverEnabled;
    });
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
    const runBtn = $('#stml_run_pipeline');
    if (runBtn) runBtn.textContent = pipelineRunning ? '停止流水线' : '立即运行流水线';
    const idxBtn = $('#stml_rebuild_index');
    if (idxBtn) idxBtn.textContent = indexBuilding ? '停止建索引' : '重建索引';
    const guidanceTa = $('#stml_guidance');
    if (guidanceTa && document.activeElement !== guidanceTa) guidanceTa.value = st?.guidance || '';
    const takeover = $('#stml_takeover');
    if (takeover && document.activeElement !== takeover) takeover.checked = Boolean(st?.takeoverEnabled);
    const legacy = $('#stml_legacy_digest');
    if (legacy) legacy.hidden = !st?.worldDigest?.trim();
    const summary = $('#stml_trigger_summary');
    if (summary) summary.textContent = triggerSummaryText();
    renderIndexList();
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
            if (!input.checked) state.triggers = state.triggers.filter((t) => t.book !== name);
            await saveState();
            worldIndex = []; indexBooksKey = '';
            refreshInjection();
            renderPanel();
            // 选书且接管开着：自动建索引（含打标签）；接管关只存选择不花钱
            if (state.takeoverEnabled && state.worldBooks.length) buildIndexOnly();
        });
    });
}

let fetchedModels = [];
function renderModelSelect() {
    const sel = $('#stml_model_select');
    if (!sel) return;
    sel.innerHTML = buildModelOptions(fetchedModels, settings.model)
        .map((o) => `<option value="${esc(o.value)}" ${o.selected ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
}

function updateChunkHint() {
    const el = $('#stml_chunk_hint');
    if (!el) return;
    const learned = settings.learnedChunkLimits?.[settings.model?.trim()];
    el.textContent = '模型吃得下就一次多吃、少调用省用量；输入超限会自动降档重试（设定→6000→3000→1500→800），'
        + '并记住这个模型能吃下的档位，下次直接用那一档。小上限免费模型会自动降到能用的档，不用手动改。'
        + (learned ? `当前模型已记住成功档位 ${learned} 字。` : '');
}

function fillSettingsForm() {
    $('#stml_api_base').value = settings.apiBase;
    $('#stml_api_key').value = settings.apiKey;
    $('#stml_model').value = settings.model;
    renderModelSelect();
    $('#stml_auto').checked = settings.autoEnabled;
    document.querySelectorAll('input[name="stml_interval_choice"]').forEach((r) => {
        r.checked = r.value === settings.intervalChoice;
    });
    $('#stml_interval_custom').value = settings.intervalRounds;
    $('#stml_interval_custom').disabled = settings.intervalChoice !== 'custom';
    document.querySelectorAll('input[name="stml_pipeline_mode"]').forEach((r) => {
        r.checked = r.value === settings.pipelineMode;
    });
    $('#stml_constant_weight').value = settings.constantWeight;
    $('#stml_inject').checked = settings.injectEnabled;
    $('#stml_depth').value = settings.injectDepth;
    $('#stml_hide').checked = settings.hideEnabled;
    $('#stml_keep').value = settings.hideKeepRecent;
    $('#stml_guidance_depth').value = settings.guidanceDepth;
    $('#stml_chunk_chars').value = settings.summaryChunkChars;
    updateChunkHint();
}

function bindPanel() {
    const dlg = $('#stml_dialog');
    $('#stml_close').onclick = () => dlg.close();
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', stopStatusTimer);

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
    bind('#stml_model', 'model', (v) => v.trim(), () => { renderModelSelect(); updateChunkHint(); });
    $('#stml_model_select').addEventListener('change', (e) => {
        if (!e.target.value) return;
        settings.model = e.target.value;
        $('#stml_model').value = settings.model;
        saveSettings();
        warnedNoConfig = false;
        updateChunkHint();
        renderPanel();
        toast('success', `已选择模型「${settings.model}」`);
    });
    bind('#stml_auto', 'autoEnabled', Boolean);
    bind('#stml_inject', 'injectEnabled', Boolean, refreshInjection);
    bind('#stml_depth', 'injectDepth', clampDepth, refreshInjection);
    bind('#stml_hide', 'hideEnabled', Boolean, async () => { applyHide(); await getContext()?.saveChat?.(); });
    bind('#stml_keep', 'hideKeepRecent', (v) => Math.max(0, Number(v) || 0), applyHide);
    bind('#stml_guidance_depth', 'guidanceDepth', clampDepth, refreshInjection);
    bind('#stml_constant_weight', 'constantWeight');
    $('#stml_chunk_chars').addEventListener('change', (e) => {
        settings.summaryChunkChars = clampChunkChars(e.target.value);
        e.target.value = settings.summaryChunkChars;
        // 改了设定就让当前模型重新从设定值试起，否则旧的低档位会一直压着新设定
        const modelName = settings.model?.trim();
        if (modelName && settings.learnedChunkLimits[modelName] != null) {
            settings.learnedChunkLimits = { ...settings.learnedChunkLimits };
            delete settings.learnedChunkLimits[modelName];
        }
        saveSettings();
        updateChunkHint();
        renderPanel();
    });

    document.querySelectorAll('input[name="stml_interval_choice"]').forEach((r) => {
        r.addEventListener('change', () => {
            settings.intervalChoice = r.value;
            if (r.value !== 'custom') settings.intervalRounds = Number(r.value);
            else settings.intervalRounds = Math.max(1, Number($('#stml_interval_custom').value) || settings.intervalRounds);
            $('#stml_interval_custom').disabled = r.value !== 'custom';
            saveSettings();
            renderPanel();
        });
    });
    $('#stml_interval_custom').addEventListener('change', (e) => {
        settings.intervalChoice = 'custom';
        settings.intervalRounds = Math.max(1, Math.min(100, Number(e.target.value) || 2));
        e.target.value = settings.intervalRounds;
        saveSettings();
        renderPanel();
    });
    document.querySelectorAll('input[name="stml_pipeline_mode"]').forEach((r) => {
        r.addEventListener('change', () => {
            settings.pipelineMode = r.value;
            saveSettings();
            renderPanel();
        });
    });

    $('#stml_takeover').addEventListener('change', async (e) => {
        const st = getState();
        if (!st) return;
        st.takeoverEnabled = e.target.checked;
        await saveState();
        refreshInjection(); // 关 = 立刻撤下触发与指导注入，只剩档案
        renderPanel();
        if (st.takeoverEnabled) {
            if (st.worldBooks.length) buildIndexOnly();
            else toast('info', '接管已开启：再勾选要接管的世界书，就会自动建索引');
        }
    });
    $('#stml_world_refresh').onclick = () => renderWorldList();
    $('#stml_world_add').onclick = async () => {
        const name = $('#stml_world_manual').value.trim();
        const st = getState();
        if (!name || !st) return;
        st.worldBooks = [...new Set([...st.worldBooks, name])];
        $('#stml_world_manual').value = '';
        await saveState();
        worldIndex = []; indexBooksKey = '';
        renderWorldList();
        renderPanel();
        if (st.takeoverEnabled) buildIndexOnly();
    };
    $('#stml_rebuild_index').onclick = () => {
        if (indexBuilding) indexCtrl?.abort();
        else buildIndexOnly({ manual: true });
    };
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
        toast('success', '指导已删除，本轮不再注入（下次流水线会重新生成）');
    };

    $('#stml_run_pipeline').onclick = () => {
        if (pipelineRunning) pipelineCtrl?.abort();
        else runPipeline({ manual: true });
    };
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
        if (!confirm('清空本聊天的档案、总结进度和指导？选书、接管开关、索引标签和本轮触发保留，聊天记录本身不受影响。')) return;
        const ctx = getContext();
        if (ctx?.chatMetadata) {
            const old = getState();
            ctx.chatMetadata[META_KEY] = {
                archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0,
                worldBooks: old?.worldBooks || [], worldDigest: old?.worldDigest || '',
                guidance: '', guidanceEnabled: old?.guidanceEnabled || false,
                takeoverEnabled: old?.takeoverEnabled || false,
                triggers: old?.triggers || [], tagCache: old?.tagCache || {}, roundsSinceRun: 0,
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
        toast('info', '进度已重置到变动点前，档案保留，点「立即运行流水线」重新合并');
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
            fetchedModels = models;
            renderModelSelect();
            if (!models.length) {
                noteFailure('test', '获取模型列表', '接口返回了空列表，请检查 API 地址是否填对（应以 /v1 结尾）');
                toast('warning', '获取到 0 个模型：请检查 API 地址是否填对（应以 /v1 结尾）');
                return;
            }
            const warn = modelSelectWarning(models.length, $('#stml_model_select')?.options.length ?? 0);
            if (warn) {
                noteFailure('test', '获取模型列表', warn);
                toast('warning', warn);
                return;
            }
            clearFailure('test');
            toast('success', `已获取 ${models.length} 个模型（耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒），点「模型（下拉选择）」选择`);
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '获取模型列表', msg);
            toast('error', '获取模型列表失败：' + msg);
        } finally { clearActivity('test'); }
    };
    $('#stml_test').onclick = async () => {
        const t0 = Date.now();
        setActivity('test', '测试连接，等待 API 返回');
        let models;
        try {
            models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            fetchedModels = models; renderModelSelect();
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '测试连接', msg);
            toast('error', '连接失败（地址都不通）：' + msg);
            clearActivity('test');
            return;
        }
        const cur = settings.model?.trim();
        const warn = cur && models.length && !models.includes(cur) ? `；注意：当前填的模型「${cur}」不在列表里` : '';
        if (!cur) {
            noteFailure('test', '测试连接', '地址通，但还没填模型名，没法验证模型是否干活');
            toast('warning', `地址通：获取到 ${models.length} 个模型，但还没填模型名，填上再测模型是否真的回复`);
            clearActivity('test');
            return;
        }
        // 地址通不等于模型干活：再发一条极短真实调用验证
        setActivity('test', `地址通（${models.length} 个模型），正在验证模型「${cur}」是否真的回复`);
        const t1 = Date.now();
        try {
            const json = await apiFetch('/chat/completions', {
                method: 'POST', timeout: 20000,
                body: JSON.stringify({
                    model: cur,
                    messages: [{ role: 'user', content: '只回复两个字：正常' }],
                    temperature: 0, max_tokens: 10,
                }),
            });
            const reply = stripFences(extractContent(json)).trim();
            if (!reply) throw new Error('模型返回了空内容');
            clearFailure('test');
            toast('success', `连接正常：${models.length} 个模型，模型「${cur}」真的回复了「${reply.slice(0, 20)}」，调用耗时 ${((Date.now() - t1) / 1000).toFixed(1)} 秒（总耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）${warn}`);
        } catch (err) {
            const msg = describeApiError(err, 20000);
            noteFailure('test', '测试连接', `地址通但模型调用失败：${msg}`);
            toast('error', `地址通（${models.length} 个模型），但模型「${cur}」调用失败：${msg}${warn}`);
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
    ensureLocalIndexQuiet();
    const dlg = $('#stml_dialog');
    if (!dlg.open) dlg.showModal();
    ensureStatusTimer();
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
    setTimeout(mountLauncher, 2000); // 菜单可能晚于扩展加载出现，补挂一次
    refreshInjection();
    ensureLocalIndexQuiet();
    onEvents(['MESSAGE_RECEIVED'], onAiReply);
    onEvents(['GENERATION_STARTED', 'MESSAGE_SENT'], refreshInjection);
    onEvents(['CHAT_CHANGED'], () => {
        warnedHistory = false;
        worldIndex = []; indexBooksKey = ''; indexListSignature = '';
        refreshInjection();
        applyHide();
        renderPanel();
        renderWorldList();
        ensureLocalIndexQuiet();
    });
    onEvents(['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED'], () => { renderPanel(); });
    console.log('[st-memory-lite] 已加载');
}

if (typeof document !== 'undefined' && globalThis.SillyTavern) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}
