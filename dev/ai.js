// ---------- Gemini 寫文案 ----------
// 只傳 note.txt 的文字（# 開頭的說明已移除）和寫作規則，不傳照片
// 日期、時間、地點、報名方式由程式填入，AI 只寫開頭、內容、結尾和 hashtag
// 初稿在「檢查並發布」寫；🔄 和修改意見先記在 status.json，由「讀取 Discord 回應」呼叫 AI，再照「全文：」的方式建立新版本

const AI_RULES = [
	'你是這個計畫的社群小編，幫忙寫 FB 和 IG 共用的貼文。',
	'規則：',
	'- 使用繁體中文（台灣用語），語氣親切、口語，不誇大，可以用少量表情符號。',
	'- 只能使用提供的資料，不可編造。沒提供的心得、氣氛、人數、合作單位、引言，整句不要寫。',
	'- 不寫任何人的姓名、電話等個資。',
	'- 依類型寫：宣傳（吸引人參加）、成果（分享活動成果）、故事（介紹計畫相關的人事物）、知識（用生活化的話解釋計畫相關的知識）。',
	'- 只回覆指定格式的 JSON，不要加其他文字。',
].join('\n');

const MAX_TAGS = 8;

let aiCalls = 0; // 這次執行已呼叫 Gemini 的次數
let aiState = null;

function readAiState() {
	if (!aiState) {
		aiState = readJson(AI_FILE, {});
		if (!aiState || typeof aiState !== 'object') {
			aiState = {};
		}
	}
	return aiState;
}

function saveAiState(change) {
	Object.assign(readAiState(), change);
	try {
		writeFileSafely(AI_FILE, JSON.stringify(aiState, null, '\t'));
	} catch (error) {
		// 存不進去時，下次執行可能再試一次 Gemini，不影響發布
	}
}

function isAiBlocked(now) {
	const { blockedUntil } = readAiState();
	return Number.isFinite(blockedUntil) && now < blockedUntil;
}

function canCallAi(now) {
	return config.ai.on && !config.dryRun && aiCalls < MAX_AI_CALLS && !isAiBlocked(now);
}

function isValidAi(ai) {
	return Boolean(ai) && typeof ai === 'object' && !Array.isArray(ai)
		&& (ai.draft === undefined || (typeof ai.draft === 'string' && DRAFT_NAME.test(ai.draft)));
}

const draftNumber = (name) => Number((DRAFT_NAME.exec(name || '') || [0, 0])[1]);

// 只有 note.txt 的貼文：決定用哪一份草稿、要不要請 AI 寫初稿。回傳 note.txt 的問題（沒有則是空字串）
// AI 寫的初稿只對應寫的時候的 note.txt；note.txt 改了就重寫，舊的草稿不再使用
function applyAi(post, files, noteHash, note) {
	const ai = isValidAi(post.status.ai) ? post.status.ai : null;
	const isCurrent = Boolean(ai) && ai.note === noteHash;
	post.noteHash = noteHash;
	if (isCurrent && ai.draft && files.includes(ai.draft) && ai.fields) {
		post.note = ai.fields;
		const deadline = ai.fields.deadline ? readNoteTime(ai.fields.deadline) : null;
		if (post.expiresAt === Infinity && deadline) {
			post.expiresAt = deadline.time;
		}
		// 用「全文：」或請 AI 重寫過的草稿編號比較大，優先使用
		if (draftNumber(post.draft) < draftNumber(ai.draft)) {
			post.draft = ai.draft;
		}
		return '';
	}
	post.draft = '';
	if (!config.ai.on) {
		return note.missing.length ? `note.txt 缺少或看不懂：${note.missing.join('、')}，請照「${EXAMPLE_NAME}」裡的 note.txt 填寫` : '';
	}
	// 空白範本：AI 也整理不出東西，不浪費額度；剛放入範本時已經通知過，同一個問題不再通知
	if (note.blank) {
		return 'note.txt 還沒填寫，請打開填寫類型、主題、重點等項目';
	}
	if (isCurrent && Array.isArray(ai.missing) && ai.missing.length) {
		return `note.txt 缺少「${ai.missing.join('」「')}」，AI 也找不到，請在 note.txt 補上`;
	}
	post.needsAi = !(isCurrent && ai.fails >= MAX_AI_FAILS);
	return '';
}

// 已開始發布的：補發時沿用送審時 AI 補上的最晚發布時間
function applyApprovedDeadline(post) {
	const ai = isValidAi(post.status.ai) ? post.status.ai : null;
	const deadline = ai && ai.fields && ai.fields.deadline ? readNoteTime(ai.fields.deadline) : null;
	if (post.expiresAt === Infinity && deadline) {
		post.expiresAt = deadline.time;
	}
}

// 這一版還有沒處理完的 🔄 或修改意見：不能照目前的文案發布
function hasPendingRewrite(post) {
	const { ai, review } = post.status;
	return isValidAi(ai) && Boolean(ai.request) && Boolean(review) && ai.request.version === review.version;
}

// 只有 note.txt、還沒有文案時，總覽說明原因
function describeAiWaiting(post) {
	if (!config.ai.on) {
		return 'note.txt 已填好，但沒有設定 Gemini（.env 的 GEMINI_API_KEY 和 GEMINI_MODEL），AI 不會寫文案；請設定，或另外放 text.txt';
	}
	if (config.dryRun) {
		return '試跑時不呼叫 AI，正式模式才會寫文案';
	}
	const ai = isValidAi(post.status.ai) ? post.status.ai : {};
	if (!post.needsAi && ai.error) {
		return `AI 寫文案失敗 ${MAX_AI_FAILS} 次，已停止：${ai.error}。修改 note.txt 後會再試`;
	}
	if (isAiBlocked(Date.now())) {
		const { blockedUntil, error } = readAiState();
		return `Gemini 暫停使用到 ${formatTime(blockedUntil)}（${error}），之後自動再試`;
	}
	return ai.error ? `等待 AI 寫文案，上次失敗：${ai.error}` : '等待 AI 寫文案，下次檢查時處理';
}

// ---------- 呼叫 Gemini ----------
// rules：給 Gemini 的規則，預設是寫文案的規則（圖卡題材用另一套）
function geminiRequest(prompt, rules = [project.intro, project.writing, AI_RULES].filter(Boolean).join('\n'), temperature = 0.7) {
	const body = Buffer.from(JSON.stringify({
		systemInstruction: { parts: [{ text: rules }] },
		contents: [{ role: 'user', parts: [{ text: prompt }] }],
		generationConfig: { responseMimeType: 'application/json', temperature },
	}), 'utf8');
	aiCalls += 1;
	return new Promise((resolve, reject) => {
		const fail = (message, extra = {}) => reject(Object.assign(new Error(message), extra));
		const request = https.request({
			hostname: 'generativelanguage.googleapis.com',
			path: `/v1beta/models/${encodeURIComponent(config.ai.model)}:generateContent`,
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, 'x-goog-api-key': config.ai.key },
			timeout: 90 * 1000,
		}, (response) => {
			const received = [];
			response.on('data', (chunk) => received.push(chunk));
			response.on('error', (error) => fail(`Gemini 連線中斷：${error.message}`, { isTemporary: true }));
			response.on('end', () => {
				const status = response.statusCode;
				let data = null;
				try {
					data = JSON.parse(Buffer.concat(received).toString('utf8'));
				} catch (error) {
					// 下面依狀態碼處理
				}
				const message = data && data.error && data.error.message ? String(data.error.message).slice(0, 200) : `HTTP ${status}`;
				if (status === 429) {
					fail(`額度用完或太頻繁（${message}）`, { isQuota: true });
				} else if ([400, 401, 403, 404].includes(status) && /api key|permission|not found|denied|unauthori/i.test(message)) {
					fail(`設定有誤，請確認 .env 的 GEMINI_API_KEY 和 GEMINI_MODEL（${message}）`, { isConfig: true });
				} else if (status >= 500) {
					fail(`Gemini 暫時無法使用（${message}）`, { isTemporary: true });
				} else if (status >= 300) {
					fail(`Gemini 回應錯誤（${message}）`);
				} else {
					const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
					const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
					const text = parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
					let result = null;
					try {
						result = JSON.parse(text);
					} catch (error) {
						// 下面統一處理
					}
					if (result && typeof result === 'object' && !Array.isArray(result)) {
						resolve(result);
					} else {
						fail(`Gemini 的回應無法解析${candidate && candidate.finishReason ? `（${candidate.finishReason}）` : ''}`);
					}
				}
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`Gemini 連線失敗：${error.message}`, { isTemporary: true }));
		request.end(body);
	});
}

// 額度用完、設定錯誤時整個 AI 暫停一段時間，並在 Discord 提醒一次
// 連線失敗或 Gemini 暫時無法使用：暫停 15 分鐘，不通知，避免每次都重試
function blockAi(error, now) {
	if (!error.isQuota && !error.isConfig) {
		saveAiState({ blockedUntil: now + 15 * MINUTE, error: error.message });
		return;
	}
	const minutes = error.isConfig ? 6 * 60 : 60;
	saveAiState({ blockedUntil: now + minutes * MINUTE, error: error.message });
	notify([{ key: `ai:${error.message}`, text: `Gemini 暫停使用 ${minutes / 60} 小時：${error.message}` }]);
}

// ---------- 文案 ----------
const clean = (value) => (typeof value === 'string' ? value.trim() : '');

function describeNoteDate(when) {
	const [, month, day] = when.date.split('-').map(Number);
	const weekday = '日一二三四五六'[new Date(`${when.date}T00:00:00Z`).getUTCDay()];
	return `${month}/${day}（${weekday}）${when.hasTime ? ` ${when.text.slice(11)}` : ''}`;
}

function pickTags(list) {
	const chosen = (Array.isArray(list) ? list : []).map(clean).map((tag) => '#' + tag.replace(/^[#＃]/, ''));
	return [...new Set([...project.fixed, ...chosen.filter((tag) => project.optional.includes(tag))])].slice(0, MAX_TAGS);
}

// 刪掉文字裡的標籤，網址裡的 # 不算；isAllowed 回傳 true 的留下
function withoutTags(text, isAllowed = () => false) {
	return clean(text).replace(/https?:\/\/\S+|www\.\S+|[#＃][\p{L}\p{N}_]+/giu, (part) => (
		!/^[#＃]/.test(part) || isAllowed(part.slice(1)) ? part : ''
	)).replace(/[ \t]+$/gm, '').trim();
}

const tagsIn = (text) => (text.replace(/https?:\/\/\S+|www\.\S+/gi, '').match(/[#＃][\p{L}\p{N}_]+/gu) || []).map((tag) => tag.slice(1));

// AI 寫的部分不能有日期、時間、網址，這些由程式填入
function findAiTextProblem(value) {
	if (/https?:\/\/|www\./i.test(value)) {
		return '寫了網址';
	}
	if (/\d{1,4}\s*[/／月.-]\s*\d{1,2}|\d{1,2}\s*[:：]\s*\d{2}/.test(value)) {
		return '寫了日期或時間';
	}
	return '';
}

function buildCaption(fields, result) {
	const opening = withoutTags(result.opening);
	const body = withoutTags(result.body);
	const closing = withoutTags(result.closing);
	const when = fields.when ? readNoteTime(fields.when, false) : null;
	let info = [];
	if (fields.type === '宣傳') {
		info = [`📌 ${fields.topic}`, `📅 時間：${describeNoteDate(when)}`, `📍 地點：${fields.place}`, ...(fields.signup ? [`📝 報名：${fields.signup}`] : [])];
	} else if (fields.type === '成果') {
		info = [`📅 ${describeNoteDate(when)}　📍 ${fields.place}`];
	}
	return [opening, info.join('\n'), body, closing, pickTags(result.hashtags).join(' ')].filter(Boolean).join('\n\n');
}

// note.txt 去掉 # 開頭的說明，傳給 AI 的只有這些文字
function noteForAi(post, content) {
	const raw = content === undefined ? readText(path.join(post.dir, 'note.txt')) : content.toString('utf8');
	return raw.replace(/^\uFEFF/, '').split(/\r?\n/)
		.filter((line) => !line.trim().startsWith('#'))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function firstDraftPrompt(post, now, feedback, content) {
	const note = post.note || {};
	const known = [
		`類型：${note.type || ''}`,
		`主題：${note.topic || ''}`,
		`日期和時間：${note.when ? note.when.text : ''}`,
		`地點：${note.place || ''}`,
		`報名方式：${note.signup || ''}`,
		`最晚發布時間：${Number.isFinite(post.expiresAt) ? formatTime(post.expiresAt) : ''}`,
	];
	return [
		'請依下面的 note.txt 寫一篇貼文。',
		'',
		'note.txt：',
		'---',
		noteForAi(post, content),
		'---',
		'',
		'程式已讀出的項目（空白表示沒寫或看不懂，請從 note.txt 的內容判斷；判斷不出來就留空，不要猜）：',
		...known,
		`今天是 ${toDate(now)}，用來判斷年份。`,
		'',
		'回覆 JSON，欄位如下：',
		'- type：宣傳、成果、故事、知識其中一個',
		'- topic：主題或活動名稱',
		'- date：活動日期 YYYY-MM-DD；time：開始時間 HH:MM（24 小時制）',
		'- place：地點；signup：報名方式（網址或說明）',
		'- deadline：最晚發布時間 YYYY-MM-DD HH:MM（報名截止或活動開始的時間）',
		...(post.useCards ? [
			'- cover：圖卡封面短標題，10 字內',
			'- headings：依序為每個重點各寫一個 10 字內小標，回傳字串陣列',
			'- question：30 字內的一句互動問題，問讀者自己的經驗、回憶或想法（例如去過哪裡、最喜歡哪一個），不要問重點裡已經有答案的問題',
		] : []),
		'- opening：開頭一句話，吸引人往下看',
		'- body：內容 2～4 句，把重點講清楚，不可空白（opening 有提問時，在這裡回答）；closing：結尾一句，例如邀請或互動問題',
		...(project.optional.length ? ['- hashtags：從這些挑 1～5 個和內容有關的：' + project.optional.join(' ')] : []),
		'opening、body、closing 不要寫標籤、日期、時間、網址，程式會另外填入。',
		...(feedback ? ['', `上一次的結果不符合規則：${feedback}，請修正。`] : []),
	].join('\n');
}

// 合併 note.txt 和 AI 整理出的項目：note.txt 有寫的優先，AI 補上的記在 guessed，送審時請使用者確認
function mergeFields(post, result) {
	const note = post.note || {};
	const guessed = [];
	const pick = (label, own, other) => {
		if (own) {
			return own;
		}
		if (other) {
			guessed.push(label);
		}
		return other || '';
	};
	const aiType = NOTE_TYPES.includes(clean(result.type)) ? clean(result.type) : '';
	const aiWhen = readNoteTime([clean(result.date), clean(result.time)].filter(Boolean).join(' '), false);
	const aiDeadline = readNoteTime(clean(result.deadline));
	const fields = {
		type: pick('類型', note.type, aiType),
		topic: pick('主題', note.topic, clean(result.topic)),
		when: pick('日期和時間', note.when && (note.when.hasTime || !aiWhen || !aiWhen.hasTime || aiWhen.date !== note.when.date) && note.when.text, aiWhen && aiWhen.text),
		place: pick('地點', note.place, clean(result.place)),
		signup: pick('報名方式', note.signup, clean(result.signup)),
		deadline: pick('最晚發布時間', Number.isFinite(post.expiresAt) ? formatTime(post.expiresAt) : '', aiDeadline && aiDeadline.text),
		points: note.points || '',
	};
	const when = fields.when ? readNoteTime(fields.when, false) : null;
	const isMissing = {
		主題: !fields.topic,
		日期和時間: !when || (fields.type === '宣傳' && !when.hasTime),
		地點: !fields.place,
		重點: !fields.points,
		最晚發布時間: !fields.deadline,
	};
	const missing = fields.type ? NOTE_REQUIRED[fields.type].filter((label) => isMissing[label]) : ['類型'];
	return { fields, guessed, missing };
}

// 讀取 note.txt 的時候和開始寫的時候內容要相同，寫完再確認一次；中途被改就丟掉結果，下次再寫
function readSameNote(post) {
	const content = fs.readFileSync(path.join(post.dir, 'note.txt'));
	return sha256(content) === post.noteHash ? content : null;
}

async function writeFirstDraft(post, now) {
	const noteHash = post.noteHash;
	const content = readSameNote(post);
	if (!content) {
		return `「${post.name}」note.txt 剛被修改，下次再寫`;
	}
	const old = isValidAi(post.status.ai) ? post.status.ai : {};
	let feedback = '';
	for (let attempt = 0; attempt < 2; attempt++) {
		const result = await geminiRequest(firstDraftPrompt(post, now, feedback, content));
		if (!readSameNote(post)) {
			return `「${post.name}」note.txt 剛被修改，下次再寫`;
		}
		const { fields, guessed, missing } = mergeFields(post, result);
		if (missing.length) {
			post.status.ai = { note: noteHash, missing };
			saveStatus(post);
			return `「${post.name}」note.txt 缺少「${missing.join('」「')}」，AI 也找不到`;
		}
		const aiText = [result.opening, result.body, result.closing].map(clean).join('\n');
		const caption = buildCaption(fields, result);
		const empty = ['opening', 'body'].find((key) => !withoutTags(result[key]));
		feedback = empty ? `沒有寫 ${empty}` : findAiTextProblem(aiText) || findCaptionProblem(caption);
		if (!feedback) {
			const name = nextDraftName(post.dir);
			fs.writeFileSync(path.join(post.dir, name), caption, { flag: 'wx' });
			// 程式寫的草稿不用等 5 分鐘：記下寫的時間，isSettling 在 5 分鐘內不看資料夾和草稿的修改時間
			// （不改回檔案時間：Docker 掛載的 Windows 資料夾不允許改資料夾時間，會出現 EPERM）
			post.status.ai = { note: noteHash, draft: name, fields, guessed, rewrites: 0, writtenAt: now };
			if (post.useCards) {
				post.status.cards = newCards(post, result);
			}
			saveStatus(post);
			return `「${post.name}」AI 已寫好文案（${name}）`;
		}
		if (attempt === 0 && !canCallAi(now)) {
			break;
		}
	}
	const fails = (old.note === noteHash && Number.isInteger(old.fails) ? old.fails : 0) + 1;
	post.status.ai = { note: noteHash, fails, error: `寫出的文案不符合規則（${feedback}）` };
	saveStatus(post);
	return `「${post.name}」AI 寫的文案不符合規則（${feedback}），第 ${fails} 次`;
}

function isNoteSettling(post, now) {
	return Math.abs(now - fs.statSync(path.join(post.dir, 'note.txt')).mtimeMs) < STABLE_TIME;
}

// 「檢查並發布」：只有 note.txt 的貼文請 AI 寫初稿。指定日期的先寫，其餘依資料夾名稱
async function writeFirstDrafts(posts, now) {
	const notes = [];
	const targets = posts
		.filter((post) => post.needsAi && !post.problem && !post.materialProblem && (post.photos.length || post.useCards) && !isNoteSettling(post, now) && !isAbandoned(post))
		.sort((a, b) => (a.tag.kind === b.tag.kind ? 0 : a.tag.kind === 'fixed' ? -1 : 1));
	for (const post of targets) {
		if (!canCallAi(now)) {
			break;
		}
		try {
			notes.push(await writeFirstDraft(post, now));
			saveAiState({ error: '' });
		} catch (error) {
			if (error.isQuota || error.isConfig || error.isTemporary) {
				blockAi(error, now);
			}
			if (error.isQuota || error.isConfig) {
				notes.push(`Gemini 暫停使用：${error.message}`);
				break;
			}
			const ai = isValidAi(post.status.ai) ? post.status.ai : {};
			const noteHash = post.noteHash;
			// 連線問題不算這篇的失敗次數
			const fails = (ai.note === noteHash && Number.isInteger(ai.fails) ? ai.fails : 0) + (error.isTemporary ? 0 : 1);
			post.status.ai = { note: noteHash, fails, error: error.message };
			try {
				saveStatus(post);
			} catch (saveError) {
				// 下次檢查會再試
			}
			notes.push(`「${post.name}」AI 寫文案失敗：${error.message}`);
			if (error.isTemporary) {
				break;
			}
		}
	}
	return notes;
}

// ---------- 🔄 和修改意見 ----------
// 使用者要求改文案：一律先暫停這篇（不沿用原本的 ✅），可以請 AI 時記下要求，由 runAiRequests 處理
// 只改記憶體裡的狀態，由呼叫的地方存檔（和已讀的圖示一起存）；回傳要回覆使用者的文字
function markRewrite(post, kind, opinion) {
	const { review, discord } = post.status;
	Object.assign(discord, { hold: true, decision: 'hold' });
	delete discord.holdBase;
	review.approved = null;
	const keep = '這篇先暫停，不會照目前的文案發布；請輸入「全文：」貼上完整文案，或取消再按一次 ✅ 沿用目前的文案。';
	if (!config.ai.on) {
		const what = kind === 'redo' ? '🔄 需要 AI 寫文案' : '依意見重寫需要 AI 寫文案';
		return `${what}，這個功能還沒啟用（.env 沒有設定 GEMINI_API_KEY 和 GEMINI_MODEL）。${keep}`;
	}
	const ai = isValidAi(post.status.ai) ? post.status.ai : {};
	const used = Number.isInteger(ai.rewrites) ? ai.rewrites : 0;
	if (used >= MAX_REWRITES) {
		return `已經請 AI 重寫 ${MAX_REWRITES} 次，達到上限，這次沒有重寫。${keep}`;
	}
	post.status.ai = { ...ai, rewrites: used, request: { kind, opinion: opinion || '', version: review.version } };
	if (!project) return '已記下重寫要求，這篇先暫停發布。計畫設定.txt 修好後，AI 會自動重寫。';
	const what = kind === 'redo' ? '收到 🔄，AI 會換一種寫法' : '收到你的意見，AI 會依意見重寫';
	return `${what}（第 ${used + 1} 次，最多 ${MAX_REWRITES} 次）。新的送審訊息稍後貼在這則論壇貼文裡，這段期間這篇不會發布。`;
}

function requestRewrite(post, kind, opinion) {
	const text = markRewrite(post, kind, opinion);
	saveStatus(post);
	return text;
}

// 網址、日期、時間（含重複的次數），改寫前後要完全相同
function captionTokens(caption) {
	const found = caption.match(/https?:\/\/\S+|www\.\S+|\d{4}\s*[-/／.年]\s*\d{1,2}\s*[-/／.月]\s*\d{1,2}|\d{1,2}\s*[/／月.-]\s*\d{1,2}|\d{1,2}\s*[:：]\s*\d{2}/gi) || [];
	return found.map((token) => token.replace(/\s/g, '')).sort().join('\n');
}

function rewritePrompt(post, request, feedback) {
	return [
		request.kind === 'redo' ? '請把下面的貼文換一種語氣或寫法重寫。' : `請依使用者的意見修改下面的貼文。使用者的意見：${request.opinion}`,
		'',
		'目前的貼文：',
		'---',
		post.caption,
		'---',
		...(post.hasNote ? ['', '參考資料（note.txt）：', '---', noteForAi(post), '---'] : []),
		'',
		'規則：日期、時間、網址、地點和報名方式要原樣保留，不要新增其他日期、時間或網址；全文 2,200 字元以內。',
		'原本的標籤保留在最後，使用者要求才增減。' + (project.optional.length ? `新增的標籤只能從這些挑：${project.optional.join(' ')}` : '不要自己新增標籤。'),
		'回覆 JSON：{"caption": "改寫後的完整貼文"}',
		...(feedback ? ['', `上一次的結果不符合規則：${feedback}，請修正。`] : []),
	].join('\n');
}

async function rewriteCaption(post, request, now) {
	let feedback = '';
	for (let attempt = 0; attempt < 2; attempt++) {
		const result = await geminiRequest(rewritePrompt(post, request, feedback));
		// 原文已有的、使用者意見提到的、設定檔列出的標籤都可以用，只刪掉 AI 自己編的
		const caption = withoutTags(result.caption, (tag) => [...project.fixed, ...project.optional].includes(`#${tag}`)
			|| tagsIn(post.caption).includes(tag) || (request.opinion || '').includes(tag));
		if (!withoutTags(caption)) {
			feedback = '沒有內容';
		} else if (captionTokens(caption) !== captionTokens(post.caption)) {
			feedback = '日期、時間或網址和原本的不同';
		} else {
			feedback = findCaptionProblem(caption);
		}
		if (!feedback) {
			return { caption };
		}
		if (!canCallAi(now)) {
			break;
		}
	}
	return { reason: `改寫的結果不符合規則（${feedback}）` };
}

// 「讀取 Discord 回應」：處理記下的 🔄 和修改意見。成功就建立新版本，新的送審訊息由後面的送出步驟貼出
async function runAiRequests(posts, now, state) {
	if (!project) return;
	const reply = (post, value) => state.outbox.push({ text: value, thread: post.status.discord.threadId, name: post.name, replyTo: '', mention: false });
	for (const post of posts) {
		const ai = isValidAi(post.status.ai) ? post.status.ai : null;
		const request = ai && ai.request;
		if (!request) {
			continue;
		}
		const { review } = post.status;
		if (post.problem || isStarted(post) || !review || request.version !== review.version || !post.caption) {
			delete ai.request; // 已經有新版本或開始發布，這個要求不再適用
			saveStatus(post);
			continue;
		}
		// 記下要求後才調低 MAX_REWRITES（例如改成 0 停止使用額度）：不呼叫 Gemini，這篇維持暫停
		const used = Number.isInteger(ai.rewrites) ? ai.rewrites : 0;
		if (used >= MAX_REWRITES) {
			delete ai.request;
			saveStatus(post);
			reply(post, `AI 重寫的上限已調整為 ${MAX_REWRITES} 次，這次沒有重寫。這篇先暫停，不會照目前的文案發布；請輸入「全文：」貼上完整文案，或取消再按一次 ✅ 沿用目前的文案。`);
			continue;
		}
		if (!canCallAi(now)) {
			if (!request.isNoticed && isAiBlocked(now)) {
				request.isNoticed = true;
				saveStatus(post);
				reply(post, `Gemini 暫停使用到 ${formatTime(readAiState().blockedUntil)}，之後會自動重寫；這段期間這篇不會發布。`);
			}
			continue;
		}
		let result;
		try {
			result = await rewriteCaption(post, request, now);
		} catch (error) {
			if (error.isQuota || error.isConfig || error.isTemporary) {
				blockAi(error, now);
				if (!request.isNoticed) {
					request.isNoticed = true;
					saveStatus(post);
					reply(post, `AI 暫時無法重寫（${error.message}），之後會自動再試；這段期間這篇不會發布。`);
				}
				continue;
			}
			result = { reason: error.message };
		}
		delete ai.request;
		let reason = result.reason || '';
		if (!reason) {
			let isSame = false;
			try {
				isSame = isSameAsCopy(post);
			} catch (error) {
				reason = `素材暫時無法讀取（${error.message}）`;
			}
			if (!reason && !isSame) {
				saveStatus(post);
				reply(post, '資料夾裡的素材剛被修改，會重新送審，請在新的送審訊息貼出後再提出修改。');
				continue;
			}
		}
		if (!reason) {
			try {
				const name = reviseCaption(post, result.caption, now);
				post.status.ai = { ...ai, rewrites: ai.rewrites + 1 };
				saveStatus(post);
				post.caption = result.caption;
				reply(post, `AI 已重寫（存成 ${name}，原本的檔案沒有修改）。新的送審訊息稍後貼在這則論壇貼文裡，請在新訊息按 ✅。`);
				continue;
			} catch (error) {
				reason = `無法儲存（${error.message}）`;
			}
		}
		saveStatus(post);
		reply(post, `AI 沒有換成新的文案：${reason}。這篇先不發布；請重新輸入修改意見、輸入「全文：」，或取消再按一次 ✅ 沿用原本的文案。`);
	}
}

// 送審訊息上方列出 AI 從 note.txt 整理的項目，請使用者確認
function describeGuessed(post) {
	const ai = post.isAiPost && isValidAi(post.status.ai) ? post.status.ai : null;
	if (!ai || !Array.isArray(ai.guessed) || !ai.guessed.length || !ai.fields) {
		return [];
	}
	const keys = { 類型: 'type', 主題: 'topic', 日期和時間: 'when', 地點: 'place', 報名方式: 'signup', 最晚發布時間: 'deadline' };
	return ['🤖 **AI 從 note.txt 整理的資料，請確認：**', ...ai.guessed.map((label) => `・${label}：${ai.fields[keys[label]] || ''}`)];
}
