// ---------- Discord 審核和通知（dev/build.js 會把這段放進 main.js 的「開始執行」之前） ----------
// 每篇一則送審訊息，Bot 先放好圖示；n8n 定時讀取圖示和回覆，不需要對外網址。
// 每次讀取都依「目前」的圖示重新決定通過與否；discord.seen 和 discord.decision 只用來判斷要不要回覆，避免重複。
// 發布前會再讀一次該篇的圖示和新回覆，讀不到就不發布新貼文；送出訊息失敗不影響發布。

function readDiscordState() {
	let state = {};
	// 損壞時不當成第一次使用，以免重新處理或略過回覆
	const broken = new Error('materials\\.discord.json 內容損壞，請先備份再刪除這個檔案');
	if (fs.existsSync(DISCORD_FILE)) {
		try {
			state = JSON.parse(readText(DISCORD_FILE));
		} catch (error) {
			throw broken;
		}
		const isList = (value) => value === undefined || Array.isArray(value);
		if (!state || typeof state !== 'object' || Array.isArray(state) || !/^\d{0,25}$/.test(state.after || '')
			|| !isList(state.outbox) || !isList(state.sent)) {
			throw broken;
		}
	}
	const text = (value) => (typeof value === 'string' ? value : '');
	return {
		after: text(state.after), // 已讀到的最後一則訊息
		botId: text(state.botId),
		outbox: Array.isArray(state.outbox) ? state.outbox.filter((item) => item && typeof item.text === 'string') : [],
		sent: Array.isArray(state.sent) ? state.sent.filter((key) => typeof key === 'string') : [], // 已排入的通知，同一件事只通知一次
		blockedUntil: Number(state.blockedUntil) || 0, // Discord 要求等待（429）到這個時間
		readError: text(state.readError),
		sendError: text(state.sendError),
	};
}

function saveDiscordState(state) {
	// 太多送不出去的訊息時丟掉最舊的；有 key 的從已排入清單移除，之後還能再通知
	const dropped = state.outbox.splice(0, Math.max(0, state.outbox.length - 200));
	const keys = new Set(dropped.flatMap((item) => (Array.isArray(item.keys) ? item.keys : [])));
	state.sent = state.sent.filter((key) => !keys.has(key)).slice(-1000);
	writeFileSafely(DISCORD_FILE, JSON.stringify(state));
}

function describeDiscordProblem() {
	if (config.dryRun || config.discord.state === 'off') {
		return '';
	}
	if (config.discord.state === 'invalid') {
		return 'Discord 設定不完整：.env 的 DISCORD_BOT_TOKEN、DISCORD_CHANNEL_ID、DISCORD_USER_ID 都要填（ID 是一長串數字），修正前不會發布新貼文';
	}
	let state;
	try {
		state = readDiscordState();
	} catch (error) {
		return `${error.message}，修正前不會發布新貼文`;
	}
	if (state.readError) {
		return `讀取失敗（讀不到時不會發布新貼文）：${state.readError}`;
	}
	return state.sendError ? `送出訊息失敗，下次再試：${state.sendError}` : '';
}

// ---------- 通知：先存進 .discord.json，由「讀取 Discord 回應」送出。發布和送審都不等 Discord ----------
// item：{ key 或 keys, text, replyTo }；text 可以是函式，收到還沒通知過的 key
function notify(items) {
	if (config.dryRun || config.discord.state !== 'on' || !items.length) {
		return;
	}
	try {
		const state = readDiscordState();
		for (const item of items) {
			const fresh = (item.keys || [item.key]).filter((key) => !state.sent.includes(key));
			if (!fresh.length) {
				continue;
			}
			state.sent.push(...fresh);
			const text = typeof item.text === 'function' ? item.text(fresh) : item.text;
			state.outbox.push({ keys: fresh, text, replyTo: item.replyTo || '', mention: !item.replyTo });
		}
		saveDiscordState(state);
	} catch (error) {
		// 通知存不進去只會少一則訊息，不影響發布
	}
}

function describeDate(date) {
	const [, month, day] = date.split('-').map(Number);
	const weekday = '日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()];
	const time = `${String(Math.floor(config.minutes / 60)).padStart(2, '0')}:${String(config.minutes % 60).padStart(2, '0')}`;
	return `${month}/${day}（${weekday}）${time}`;
}

// 到發文時間仍未審核提醒一次；整週沒通過、素材被改、重複、過期、排不進去也各通知一次
function queueReviewNotices(posts, now) {
	const items = [];
	for (const post of posts) {
		const { id, schedule, review } = post.status;
		const key = id || post.name;
		if (post.duplicateOf) {
			items.push({ key: `duplicate:${key}:${post.name}`, text: `「${post.name}」和「${post.duplicateOf}」是同一篇（可能是複製的資料夾），兩篇都先停下，請移走多餘的那份。` });
		}
		if (post.missedWeek) {
			items.push({ key: `missed:${key}:${post.missedWeek}`, text: `「${post.name}」${post.missedWeek} 那一週沒有通過審核，沒有發布，已重新排隊。` });
		}
		if (post.resubmitted && !post.isSaveFailed) {
			items.push({ key: `changed:${key}:${post.resubmitted}`, text: `「${post.name}」通過後素材被修改，已停止發布並重新送審，請在新的送審訊息按 ✅。` });
		}
		if (post.materialProblem && review && review.approved === review.version) {
			items.push({ key: `broken:${key}:${review.version}`, text: `「${post.name}」通過後素材有問題：${post.materialProblem}。這篇不會發布，修好後會重新送審。` });
		}
		if (post.problem) {
			continue;
		}
		const { label, note } = classify(post, now);
		if (label === '已過期' || label === '排不進去') {
			items.push({ key: `${label}:${key}:${review ? review.version : 0}`, text: `「${post.name}」${label}：${note}` });
		}
		if (label === '待審核' && schedule && schedule.date && isDue(post, now, config)) {
			const limit = schedule.kind === 'weekly' ? '到週日 23:59 仍未通過，這週就不發。' : '';
			items.push({
				key: `remind:${key}:${review.version}:${schedule.date}`,
				text: `⏰「${post.name}」預定 ${describeDate(schedule.date)} 發布，但還沒通過審核。按 ✅ 後會在下次檢查時發布。${limit}`,
			});
		}
	}
	notify(items);
}

function queueResultNotice(post, result) {
	const { id, attempts, fb, ig } = post.status;
	const text = result.label === '已發布'
		? `✅ 已發布「${post.name}」\nFB：${fb.link || '（沒有取得連結）'}\nIG：${ig.link || '（沒有取得連結）'}`
		: `⚠️「${post.name}」${result.label}${result.note ? `：${result.note}` : ''}`;
	notify([{ key: `result:${id}:${attempts}`, text }]);
}

function queueStockNotice(missing) {
	notify([{
		keys: missing.map((date) => `stock:${date}`),
		text: (keys) => `📦 素材不足：${keys.map((key) => describeDate(key.slice(6)).slice(0, -5)).join('、')} 還沒有貼文，請在 materials 新增資料夾。`,
	}]);
}

// ---------- 呼叫 Discord API ----------
function describeDiscordError(status, data) {
	const code = data && data.code;
	if (status === 401) {
		return 'Bot token 無效，請到 Discord Developer Portal 重設 token，更新 .env 的 DISCORD_BOT_TOKEN 後重建容器';
	}
	if (code === 10003) {
		return '找不到頻道，請確認 .env 的 DISCORD_CHANNEL_ID';
	}
	if (code === 10008) {
		return '訊息已被刪除';
	}
	if (status === 403 || code === 50001 || code === 50013) {
		return 'Bot 在這個頻道的權限不足，需要：檢視頻道、傳送訊息、嵌入連結、附加檔案、新增反應、讀取訊息歷史';
	}
	if (status === 429) {
		return 'Discord 要求稍後再試（太頻繁）';
	}
	if (status >= 500) {
		return `Discord 暫時無法使用（HTTP ${status}）`;
	}
	return `Discord 回應錯誤：${(data && data.message) || '未知錯誤'}（HTTP ${status}${code ? `，代碼 ${code}` : ''}）`;
}

function discordRequest(config, method, apiPath, { json, files } = {}) {
	const headers = {
		Authorization: `Bot ${config.discord.token}`,
		'User-Agent': 'DiscordBot (social-autopost, 1.0)',
	};
	let body = Buffer.alloc(0);
	if (files) {
		const boundary = `----discord${Date.now()}${Math.random().toString(16).slice(2)}`;
		const chunks = [
			Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n`),
			Buffer.from(JSON.stringify(json), 'utf8'),
			Buffer.from('\r\n'),
		];
		files.forEach(({ name, content }, index) => {
			chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files[${index}]"; filename="${name}"\r\nContent-Type: image/jpeg\r\n\r\n`));
			chunks.push(content, Buffer.from('\r\n'));
		});
		chunks.push(Buffer.from(`--${boundary}--\r\n`));
		body = Buffer.concat(chunks);
		headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
	} else if (json) {
		body = Buffer.from(JSON.stringify(json), 'utf8');
		headers['Content-Type'] = 'application/json';
	}
	if (method !== 'GET') {
		headers['Content-Length'] = body.length;
	}

	return new Promise((resolve, reject) => {
		// uncertain：Discord 可能已處理，只是沒收到明確結果
		const fail = (message, extra) => reject(Object.assign(new Error(message), extra));
		const request = https.request({
			hostname: 'discord.com',
			path: `${DISCORD_API}/${apiPath}`,
			method,
			headers,
			timeout: files ? 120 * 1000 : 15 * 1000,
		}, (response) => {
			const received = [];
			response.on('data', (chunk) => received.push(chunk));
			response.on('error', (error) => fail(`Discord 連線中斷：${error.message}`, { uncertain: true }));
			response.on('end', () => {
				const status = response.statusCode;
				let data = null;
				try {
					const text = Buffer.concat(received).toString('utf8');
					data = text ? JSON.parse(text) : null;
				} catch (error) {
					// 下面依狀態碼處理
				}
				if (status === 204 || (status < 300 && data)) {
					resolve(data);
					return;
				}
				if (status < 300) {
					fail('Discord 回應無法解析', { uncertain: true, status });
					return;
				}
				const retryAfter = status === 429 ? Number((data && data.retry_after) || response.headers['retry-after']) || 60 : 0;
				fail(describeDiscordError(status, data), { status, code: data && data.code, retryAfter, uncertain: status >= 500 });
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`Discord 連線失敗：${error.message}`, { uncertain: true }));
		request.end(body);
	});
}

// 限制每次執行的時間和次數；429 等待時間短才重試，長的記下來，期間不再呼叫
function makeDiscordClient(config, state, budget) {
	const deadline = Date.now() + budget;
	const local = (message) => Object.assign(new Error(message), { local: true });
	let count = 0;
	return async (method, apiPath, options) => {
		for (let tries = 0; ; tries++) {
			if (state.blockedUntil > Date.now()) {
				throw local(`Discord 要求等到 ${formatTime(state.blockedUntil)} 後再試`);
			}
			if (count >= MAX_DISCORD_CALLS || Date.now() > deadline) {
				throw local('這次呼叫 Discord 的時間或次數已用完，下次再繼續');
			}
			count += 1;
			try {
				return await discordRequest(config, method, apiPath, options);
			} catch (error) {
				if (error.status === 429) {
					if (tries < 2 && error.retryAfter <= 10) {
						await wait(error.retryAfter * 1000 + 200);
						continue;
					}
					state.blockedUntil = Date.now() + error.retryAfter * 1000;
				}
				throw error;
			}
		}
	};
}

// 整個 Discord 都無法使用的錯誤；其他錯誤只影響那一則訊息
function isFatal(error) {
	return Boolean(error.local) || error.status === 401 || error.status === 429 || error.code === 10003 || (error.uncertain && !error.status);
}

const compareId = (a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
const stripVariation = (text) => String(text || '').replace(/\uFE0F/g, '');
const findEmoji = (name) => Object.values(EMOJIS).find((emoji) => stripVariation(emoji) === stripVariation(name)) || '';
const REVIEW_EMOJIS = [EMOJIS.approve, EMOJIS.skip, EMOJIS.reject, EMOJIS.redo];

async function addReaction(call, config, messageId, emoji) {
	const at = `channels/${config.discord.channel}/messages/${messageId}/reactions/`;
	try {
		await call('PUT', `${at}${encodeURIComponent(emoji)}/@me`);
	} catch (error) {
		// ⏭️ 有沒有加上 FE0F 的寫法，被拒絕時換另一種
		if (error.code !== 10014 || !emoji.includes('\uFE0F')) {
			throw error;
		}
		await call('PUT', `${at}${encodeURIComponent(stripVariation(emoji))}/@me`);
	}
	await wait(300); // 圖示的速率限制比較嚴
}

// ---------- 讀取圖示 ----------
function isReviewing(post, now) {
	const { review, discord } = post.status;
	return !post.problem && Boolean(review) && Boolean(discord) && typeof discord.messageId === 'string'
		&& /^\d+$/.test(discord.messageId) && discord.version === review.version
		&& !isStarted(post) && !isStopped(post) && now <= post.expiresAt;
}

function approvedText(post, now) {
	const { schedule } = post.status;
	if (schedule.kind === 'weekly' && schedule.week && now >= toTime(addDays(schedule.week, 7))) {
		return '已通過。原本那一週已經過了，會排到之後的週次，日期可在總覽查看。';
	}
	if (schedule.kind === 'rush' && !schedule.date) {
		return '已通過，會排到最近一個沒有其他貼文的日子，排定的日期可在總覽查看。';
	}
	if (!schedule.date) {
		return '已通過，排到日期後就會發布，日期可在總覽查看。';
	}
	if (now >= toTime(schedule.date, config.minutes)) {
		return '已通過，下次檢查（每小時 30 分）時發布。';
	}
	return `已通過，預計 ${describeDate(schedule.date)} 發布。`;
}

// chosen：使用者本人目前按的圖示。每次都依目前的圖示決定通過與否，只有決定改變時才回覆
function changeDecision(post, chosen, state, now) {
	const { review, schedule, discord } = post.status;
	const seen = new Set(Array.isArray(discord.seen) ? discord.seen : []);
	const added = [...chosen].filter((emoji) => !seen.has(emoji));
	const isChanged = added.length > 0 || [...seen].some((emoji) => !chosen.has(emoji));
	const decisive = [EMOJIS.approve, EMOJIS.skip, EMOJIS.reject].filter((emoji) => chosen.has(emoji));
	// 讀不到回覆而暫停的：暫停後第一次讀到的圖示只當基準，之後 ✅ ⏭️ ❌ 有變化才解除
	let isHoldChanged = false;
	if (discord.hold) {
		if (typeof discord.holdBase !== 'string') {
			discord.holdBase = decisive.join('');
			isHoldChanged = true;
		} else if (discord.holdBase !== decisive.join('')) {
			delete discord.hold;
			delete discord.holdBase;
			isHoldChanged = true;
		}
	}
	const names = { [EMOJIS.approve]: 'approve', [EMOJIS.skip]: 'skip', [EMOJIS.reject]: 'reject' };
	let decision = decisive.length > 1 ? 'conflict' : names[decisive[0]] || '';
	if (discord.hold) {
		decision = 'hold';
	}
	const before = discord.decision || '';
	const approved = decision === 'approve' ? review.version : null;
	const replies = [];
	let isDirty = isChanged || isHoldChanged || decision !== before || review.approved !== approved;

	review.approved = approved;
	if (schedule.kind === 'rush' && decision !== 'approve' && schedule.date) {
		schedule.date = ''; // 插隊的日期在通過後才排，撤回時讓出
		isDirty = true;
	}
	if (decision !== before) {
		if (decision === 'conflict') {
			replies.push(`同時有 ${decisive.join(' ')}，我不確定要怎麼做，這篇先不發布。請只留一個圖示。`);
		} else if (decision === 'approve') {
			replies.push(approvedText(post, now));
		} else if (decision === 'skip') {
			// 讓出的週次記在 schedule.skip，之後只排到更晚的週次；取消 ⏭️ 也不會排回去
			if (schedule.kind === 'weekly' && schedule.week) {
				schedule.skip = schedule.week;
				Object.assign(schedule, { date: '', week: '' });
			}
			replies.push('好的，這次不發，素材留到之後的週次。之後要發布時，請取消 ⏭️ 再按 ✅。');
		} else if (decision === 'reject') {
			replies.push('已放棄這版文案，素材保留。要換文案，請用「回覆」回覆這則，開頭寫「全文：」再貼上完整文案。');
		} else if (decision === '' && before === 'approve') {
			replies.push('已撤回通過，這篇不會發布。');
		}
	}
	if (added.includes(EMOJIS.redo)) {
		replies.push('🔄 需要 AI 寫文案，這個功能還沒啟用。要換文案，請用「回覆」回覆這則，開頭寫「全文：」再貼上完整文案。');
	}
	discord.seen = [...chosen].sort();
	discord.decision = decision;
	if (isDirty) {
		saveStatus(post);
	}
	for (const text of replies) {
		state.outbox.push({ text, replyTo: discord.messageId, mention: false });
	}
}

// 查出按這個圖示的人；私人頻道通常只有幾個人，最多查 5 頁
async function listReactors(call, at, name) {
	const users = [];
	let after = '';
	for (let page = 0; page < 5; page++) {
		const batch = await call('GET', `${at}/reactions/${encodeURIComponent(name)}?limit=100${after ? `&after=${after}` : ''}`);
		if (!Array.isArray(batch)) {
			throw new Error('Discord 回傳的圖示資料格式不正確');
		}
		users.push(...batch);
		if (batch.length < 100) {
			return users;
		}
		after = batch[batch.length - 1].id;
	}
	throw new Error('按圖示的人太多，無法確認');
}

// 讀出使用者本人目前按的圖示（chosen）和 Bot 已放的圖示（mine）
async function readChosen(call, config, messageId) {
	const at = `channels/${config.discord.channel}/messages/${messageId}`;
	const message = await call('GET', at);
	const chosen = new Set();
	const mine = new Set();
	for (const reaction of message.reactions || []) {
		const emoji = findEmoji(reaction.emoji && reaction.emoji.name);
		if (!emoji) {
			continue;
		}
		if (reaction.me) {
			mine.add(emoji);
		}
		const normal = reaction.count_details ? reaction.count_details.normal : reaction.count;
		// 扣掉 Bot 自己放的，還有人按才查是誰按的
		if (normal - (reaction.me ? 1 : 0) > 0) {
			const users = await listReactors(call, at, reaction.emoji.name);
			if (users.some((user) => user && user.id === config.discord.user)) {
				chosen.add(emoji);
			}
		}
	}
	return { chosen, mine };
}

async function readReactions(call, config, post, now, state, fix) {
	const { discord } = post.status;
	let result;
	try {
		result = await readChosen(call, config, discord.messageId);
	} catch (error) {
		if (error.code !== 10008) {
			throw error;
		}
		// 送審訊息被刪除：沒有通過的證據，撤回並重新貼一次
		const { review, schedule } = post.status;
		review.approved = null;
		if (schedule.kind === 'rush') {
			schedule.date = '';
		}
		post.status.discord = { old: [...(discord.old || []), discord.messageId].slice(-20), lost: true };
		saveStatus(post);
		return;
	}
	const { chosen, mine } = result;
	const missing = REVIEW_EMOJIS.filter((emoji) => !mine.has(emoji));
	if (missing.length) {
		fix.push({ id: discord.messageId, missing });
	}
	changeDecision(post, chosen, state, now);
}

// ---------- 讀取回覆 ----------
const INTENT_HINT = '我讀不到你的訊息內容。請到 Discord Developer Portal 的 Bot 頁面開啟「Message Content Intent」。';

function nextDraftName(dir) {
	const numbers = fs.readdirSync(dir).map((name) => DRAFT_NAME.exec(name)).filter(Boolean).map((match) => Number(match[1]));
	return `draft-v${Math.max(0, ...numbers) + 1}.txt`;
}

// 「全文：」只換文案：沿用已審核副本的照片，建立新的送審版本。舊版的通過紀錄和送審訊息隨之失效
// 新副本寫好並核對後，才一次寫入 status.json
function reviseCaption(post, text, now) {
	const { status } = post;
	const before = JSON.stringify(status);
	const old = status.review;
	const oldDir = copyDirOf(post);
	const copy = readCopy(post);
	if (!copy) {
		throw new Error('送審副本不完整');
	}
	const content = Buffer.from(text, 'utf8');
	const name = nextDraftName(post.dir);
	fs.writeFileSync(path.join(post.dir, name), content, { flag: 'wx' });
	const source = { ...old.source };
	delete source[post.draft];
	source[name] = sha256(content);
	const review = { version: old.version + 1, approved: null, submittedAt: formatTime(now), source, draft: name, copy: {} };
	while (fs.existsSync(path.join(post.dir, `${COPY_PREFIX}${review.version}`))) {
		review.version += 1;
	}
	const target = path.join(post.dir, `${COPY_PREFIX}${review.version}`);
	fs.mkdirSync(target);
	try {
		for (const [file, data] of copy) {
			const value = file === 'text.txt' ? content : data;
			fs.writeFileSync(path.join(target, file), value);
			review.copy[file] = sha256(value);
		}
		const discord = status.discord || {};
		status.review = review;
		status.discord = { old: [...(discord.old || []), ...(discord.messageId ? [discord.messageId] : [])].slice(-20) };
		if (status.schedule.kind === 'rush') {
			status.schedule.date = ''; // 和一般重新送審一樣，通過後重新找日子
		}
		if (!readCopy(post)) {
			throw new Error('送審副本寫入後的內容不正確');
		}
		saveStatus(post);
	} catch (error) {
		post.status = JSON.parse(before);
		try {
			removeCopy(target);
		} catch (removeError) {
			// 沒有記錄在 status.json 的資料夾不會被使用
		}
		throw error;
	}
	post.draft = name;
	try {
		removeCopy(oldDir);
	} catch (error) {
		// 舊副本刪不掉只會占空間
	}
	return name;
}

function replyWithFullText(post, text, now) {
	if (post.problem || isStarted(post)) {
		return '這篇已經開始發布或需要人工確認，不能換文案。';
	}
	if (!text) {
		return '「全文：」後面沒有文案，沒有修改。';
	}
	if (text.includes('\uFFFD')) {
		return '文案有無法辨識的字元，沒有修改。';
	}
	const problem = findCaptionProblem(text);
	if (problem) {
		return `沒有換文案：${problem}。`;
	}
	if (!isSameAsCopy(post)) {
		return '資料夾裡的素材剛被修改，會重新送審，請在新的送審訊息回覆。';
	}
	let name;
	try {
		name = reviseCaption(post, text, now);
	} catch (error) {
		return `沒有換文案：無法儲存（${error.message}）。`;
	}
	return `已換成你的文案（存成 ${name}，原本的 text.txt 沒有修改）。新的送審訊息稍後貼出，請在新訊息按 ✅。`;
}

// 訊息編號 → 貼文
function buildTable(posts, donePosts) {
	const table = new Map();
	for (const post of [...posts, ...donePosts]) {
		const { discord, review } = post.status;
		if (!discord || (post.problem && !post.duplicateOf)) {
			continue;
		}
		for (const id of Array.isArray(discord.old) ? discord.old : []) {
			table.set(id, { post, isOld: true });
		}
		if (discord.messageId) {
			const isDone = donePosts.includes(post) || isStarted(post);
			table.set(discord.messageId, { post, isOld: !review || discord.version !== review.version, isDone, isProblem: Boolean(post.problem) });
		}
	}
	return table;
}

// 上次貼送審訊息時中斷、還沒記下編號的，讀到這則訊息時補記，後面的回覆才對得上
function adoptReview(message, posts, table) {
	const lines = typeof message.content === 'string' ? message.content.split('\n') : [];
	for (const post of posts) {
		const { id, review, discord } = post.status;
		if (!discord || !discord.sending || !review || discord.sending.version !== review.version || post.problem) {
			continue;
		}
		if (lines.includes(`#${id}-v${review.version}`)) {
			const old = [...(discord.old || []), ...(discord.messageId ? [discord.messageId] : [])];
			post.status.discord = { messageId: message.id, version: review.version, seen: [], decision: '', old: old.slice(-20) };
			saveStatus(post);
			table.set(message.id, { post, isOld: false });
		}
	}
}

function handleMessage(message, context) {
	const { config, posts, table, now, state } = context;
	if (!message.author) {
		return;
	}
	if (message.author.id === state.botId) {
		adoptReview(message, posts, table);
		return;
	}
	if (message.author.id !== config.discord.user) {
		return; // 只接受使用者本人；其他人的訊息略過
	}
	const reply = (text) => state.outbox.push({ text, replyTo: message.id, mention: false });
	// 說明類的回覆有上限，避免洗版；換文案、暫停等審核動作一律處理
	const answer = (text) => {
		if (context.answers < MAX_DISCORD_SENDS) {
			context.answers += 1;
			reply(text);
		}
	};
	const content = typeof message.content === 'string' ? message.content : '';
	const reference = message.type === 19 && message.message_reference ? message.message_reference.message_id : '';
	const target = reference ? table.get(reference) : null;
	const isCurrent = target && !target.isDone && !target.isOld;
	if (isCurrent && target.isProblem) {
		// 複製的資料夾：兩份都暫停，移走一份後也要重新確認，不沿用之前的 ✅
		for (const post of posts.filter((item) => item.status.discord && item.status.discord.messageId === reference)) {
			Object.assign(post.status.discord, { hold: true, decision: 'hold' });
			delete post.status.discord.holdBase;
			post.status.review.approved = null;
			saveStatus(post);
		}
		reply(`「${target.post.name}」目前有問題：${target.post.problem}。這篇先停下，這則回覆沒有處理；問題解決後請重新回覆，或取消再按一次 ✅。`);
		return;
	}
	if (!content.trim() && !(message.attachments || []).length) {
		if (isCurrent) {
			// 讀不到使用者對這篇的回覆，不能假設沒有要修改：先暫停，重新按圖示或回覆後解除
			const { status } = target.post;
			status.discord.hold = true;
			status.discord.decision = 'hold';
			delete status.discord.holdBase;
			status.review.approved = null;
			saveStatus(target.post);
			reply(`${INTENT_HINT}為了安全，這篇先不發布；修正後請取消再按一次 ✅，或重新回覆「全文：」。`);
		} else {
			answer(INTENT_HINT);
		}
	} else if (!target) {
		answer('我不確定你說的是哪一篇。請在要處理的那則送審訊息上按「回覆」再輸入，我才知道是哪一篇。');
	} else if (target.isDone) {
		answer(`「${target.post.name}」已經開始發布，不能再修改。`);
	} else if (target.isOld) {
		answer(`這是「${target.post.name}」舊版的送審訊息，請回覆最新的那則。`);
	} else {
		const full = /^\s*全文\s*[：:]/.exec(content);
		if (!full) {
			answer('依意見重寫需要 AI 寫文案，這個功能還沒啟用。要換文案，請回覆「全文：」再貼上完整文案。');
			return;
		}
		const version = target.post.status.review.version;
		reply(replyWithFullText(target.post, content.slice(full[0].length).trim(), now));
		if (target.post.status.review.version !== version) {
			table.set(reference, { post: target.post, isOld: true });
		}
	}
}

// 依訊息編號順序處理新訊息；全部讀完才回傳 true。還沒讀完的下次接著讀
async function readMessages(call, config, posts, donePosts, now, state) {
	const channel = config.discord.channel;
	const table = buildTable(posts, donePosts);
	if (!state.after) {
		// 第一次使用，或 .discord.json 被刪掉：從仍有效的最早一則送審訊息開始讀；沒有的話從最新的訊息開始
		// 貼出後中斷、還沒記下編號的送審訊息，在最近 100 則找，後面的回覆才不會漏掉
		const known = [...table.keys()];
		const markers = posts.filter((post) => !post.problem && post.status.discord && post.status.discord.sending
			&& post.status.review && post.status.discord.sending.version === post.status.review.version)
			.map((post) => `#${post.status.id}-v${post.status.review.version}`);
		if (markers.length) {
			const recent = await call('GET', `channels/${channel}/messages?limit=100`);
			known.push(...recent.filter((message) => message && message.author && message.author.id === state.botId
				&& typeof message.content === 'string' && message.content.split('\n').some((line) => markers.includes(line)))
				.map((message) => message.id));
		}
		known.sort(compareId);
		if (known.length) {
			state.after = (BigInt(known[0]) - 1n).toString();
		} else {
			const [latest] = await call('GET', `channels/${channel}/messages?limit=1`);
			state.after = latest ? latest.id : '0';
			return true;
		}
	}
	const context = { config, posts, table, now, state, answers: 0 };
	for (let page = 0; page < 20; page++) {
		const batch = (await call('GET', `channels/${channel}/messages?after=${state.after}&limit=100`))
			.filter((message) => message && /^\d+$/.test(message.id) && compareId(message.id, state.after) > 0)
			.sort((a, b) => compareId(a.id, b.id));
		for (const message of batch) {
			handleMessage(message, context);
			state.after = message.id;
		}
		if (batch.length < 100) {
			return true;
		}
	}
	return false;
}

// ---------- 送出 ----------
function noteForReview(content) {
	return content.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
		.filter((line) => !line.trim().startsWith('#'))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function buildReview(post, copy, marker) {
	const { schedule, review, discord } = post.status;
	const photos = [...copy.keys()].filter((name) => /^\d+\.jpg$/.test(name)).sort();
	const files = [];
	let size = 0;
	for (const name of photos) {
		const content = copy.get(name);
		if (size + content.length > MAX_PREVIEW_SIZE) {
			break;
		}
		files.push({ name, content });
		size += content.length;
	}
	let when = '尚未排定，排到日期後在總覽顯示';
	if (schedule.date) {
		when = describeDate(schedule.date);
	} else if (schedule.kind === 'rush') {
		when = '插隊：通過後排到最近一個沒有其他貼文的日子';
	}
	const lines = [
		`📝 **送審：${post.name}**（第 ${review.version} 版）`,
		`預定發布：${when}`,
		...(post.expiresAt < Infinity ? [`最晚發布：${formatTime(post.expiresAt)}`] : []),
		`照片：${photos.length} 張${files.length < photos.length ? `（檔案太大，只附前 ${files.length} 張，其餘請到資料夾查看）` : ''}`,
		'⚠️ **通過表示照片已取得公開同意**',
		'',
		'✅ 通過　⏭️ 這次不發　❌ 放棄這版　🔄 換語氣（AI 尚未啟用）',
		'要換文案：用「回覆」回覆這則，開頭寫「全文：」再貼上完整文案',
		...(discord && discord.lost ? ['（原本的送審訊息不見了，這是重新貼出的）'] : []),
		marker,
	];
	const caption = copy.get('text.txt').toString('utf8').replace(/^\uFEFF/, '').trim();
	const embeds = [{ title: 'FB 和 IG 文案（兩邊相同）', description: caption.slice(0, 4000) }];
	const note = copy.has('note.txt') ? noteForReview(copy.get('note.txt')) : '';
	if (note) {
		embeds.push({ title: '原始重點（note.txt）', description: note.slice(0, 1500) });
	}
	return {
		json: {
			content: lines.join('\n').slice(0, 2000),
			embeds,
			attachments: files.map(({ name }, id) => ({ id, filename: name })),
			allowed_mentions: { parse: [] },
		},
		files,
	};
}

// Discord 啟用時，每個版本都要有送審訊息；以前手動通過的也要在 Discord 重新按 ✅
function needsReviewMessage(post, now) {
	const { review, discord } = post.status;
	if (post.problem || !review || isStarted(post) || isStopped(post) || now > post.expiresAt) {
		return false;
	}
	if (discord && discord.failedVersion === review.version && Math.abs(now - (discord.failedAt || 0)) < DAY) {
		return false; // Discord 拒絕過這個版本，一天後或改了素材才再試，避免每 5 分鐘重送
	}
	return !discord || discord.version !== review.version || !discord.messageId;
}

async function sendReview(call, config, post, now, state) {
	const { status } = post;
	const { review } = status;
	const discord = status.discord || {};
	const copy = isSameAsCopy(post) ? readCopy(post) : null;
	if (!copy) {
		return; // 素材被改過，等重新送審
	}
	const channel = config.discord.channel;
	const marker = `#${status.id}-v${review.version}`;
	let message = null;
	if (discord.sending && discord.sending.version === review.version) {
		// 上次送出時中斷，讀取進度又已經超過那則訊息時，在最近的訊息裡找，避免重複
		const recent = await call('GET', `channels/${channel}/messages?limit=100`);
		message = recent.find((item) => item && item.author && item.author.id === state.botId
			&& typeof item.content === 'string' && item.content.split('\n').includes(marker)) || null;
	}
	const old = [...(Array.isArray(discord.old) ? discord.old : []), ...(discord.messageId ? [discord.messageId] : [])].slice(-20);
	if (!message) {
		status.discord = { old, lost: discord.lost, sending: { version: review.version, at: formatTime(now) } };
		saveStatus(post);
		try {
			message = await call('POST', `channels/${channel}/messages`, buildReview(post, copy, marker));
		} catch (error) {
			if (error.status === 400 || error.status === 413) {
				status.discord = { old, failedVersion: review.version, failedAt: now, error: error.message };
				saveStatus(post);
			}
			throw error;
		}
	}
	status.discord = { messageId: message.id, version: review.version, seen: [], decision: '', old };
	saveStatus(post);
	for (const emoji of REVIEW_EMOJIS) {
		await addReaction(call, config, message.id, emoji);
	}
}

// 依序送出通知和回覆、送審訊息、補上缺少的圖示；單一則失敗不擋其他的，整個 Discord 不能用時才停
async function sendAll(call, config, posts, now, state, fix) {
	const errors = [];
	const attempt = async (task) => {
		try {
			await task();
		} catch (error) {
			if (isFatal(error)) {
				throw error;
			}
			errors.push(error.message);
		}
	};
	const pending = state.outbox.splice(0, MAX_DISCORD_SENDS);
	const retry = [];
	try {
		// 先記下「已取出」：.discord.json 寫不進去時不送，避免每 5 分鐘重送同一批
		saveDiscordState(state);
	} catch (error) {
		state.outbox.unshift(...pending);
		throw Object.assign(new Error(`無法寫入 materials\\.discord.json，先不送出：${error.message}`), { local: true });
	}
	try {
		while (pending.length) {
			const item = pending.shift();
			const json = {
				content: `${item.mention ? `<@${config.discord.user}> ` : ''}${item.text}`.slice(0, 2000),
				allowed_mentions: { users: item.mention ? [config.discord.user] : [] },
			};
			if (item.replyTo) {
				json.message_reference = { message_id: item.replyTo, fail_if_not_exists: false };
			}
			try {
				await call('POST', `channels/${config.discord.channel}/messages`, { json });
			} catch (error) {
				// 連線中斷時不確定有沒有送出，當作已送出，寧可少一則也不重複
				// token、權限、太頻繁、這次的次數用完：之後再送；其他錯誤最多試 3 次
				const isWaiting = error.local || [401, 403, 429].includes(error.status);
				const tries = (item.tries || 0) + (isWaiting ? 0 : 1);
				if ((error.status || error.local) && tries < 3) {
					retry.push({ ...item, tries });
				}
				if (isFatal(error)) {
					throw error;
				}
				errors.push(error.message);
			}
		}
	} finally {
		state.outbox.unshift(...retry, ...pending);
	}
	for (const post of posts.filter((item) => needsReviewMessage(item, now) && isSameAsCopy(item)).slice(0, MAX_REVIEW_SENDS)) {
		await attempt(() => sendReview(call, config, post, now, state));
	}
	for (const { id, missing } of fix.slice(0, MAX_REVIEW_SENDS)) {
		await attempt(async () => {
			for (const emoji of missing) {
				await addReaction(call, config, id, emoji);
			}
		});
	}
	state.sendError = errors[0] || '';
}

// mode：read 只讀取並處理圖示和回覆（發布前用）；full 另外貼出送審訊息、通知和回覆
// ok：新訊息全部讀完（沒有漏掉的換文案）；圖示另外在發布前逐篇確認
async function syncDiscord(config, now, mode) {
	if (config.discord.state === 'off') {
		return { ok: true, notes: [] };
	}
	if (config.discord.state === 'invalid') {
		return { ok: false, notes: [describeDiscordProblem()] };
	}
	let state;
	try {
		state = readDiscordState();
	} catch (error) {
		return { ok: false, notes: [error.message] }; // 不覆寫損壞的檔案
	}
	const notes = [];
	const call = makeDiscordClient(config, state, mode === 'read' ? 60 * 1000 : 180 * 1000);
	let ok = false;
	try {
		state.botId = String((await call('GET', 'users/@me')).id || '');
		if (state.botId === config.discord.user) {
			throw new Error('.env 的 DISCORD_USER_ID 填成 Bot 自己的 ID，請改成你自己的使用者 ID');
		}
		const posts = listPosts(ROOT);
		const donePosts = listPosts(DONE_DIR);
		markDuplicates(posts, donePosts);
		ok = await readMessages(call, config, posts, donePosts, now, state);
		if (!ok) {
			notes.push('Discord 的新訊息太多，這次沒讀完，下次接著讀');
		}
		const fix = [];
		for (const post of posts.filter((item) => isReviewing(item, now))) {
			try {
				await readReactions(call, config, post, now, state, fix);
			} catch (error) {
				// 單一篇讀不到不擋其他篇；這篇維持原本的決定，發布前還會再確認
				if (isFatal(error)) {
					throw error;
				}
				notes.push(`「${post.name}」的圖示讀取失敗：${error.message}`);
			}
		}
		state.readError = '';
		if (mode === 'full') {
			try {
				await sendAll(call, config, posts, now, state, fix);
			} catch (error) {
				state.sendError = error.message;
			}
			if (state.sendError) {
				notes.push(`Discord 送出失敗：${state.sendError}`);
			}
		}
	} catch (error) {
		state.readError = error.message;
		notes.push(`Discord 讀取失敗：${error.message}`);
	}
	try {
		saveDiscordState(state);
	} catch (error) {
		// 圖示的處理結果已存在各篇的 status.json；讀取進度存不進去時，待送的回覆也送不出去，不會重複
		notes.push(`無法寫入 materials\\.discord.json：${error.message}`);
	}
	return { ok, notes };
}

// 發布前最後確認：只讀不寫。這一篇仍是本人 ✅ 的同一版，而且上傳期間使用者沒有新訊息才發布
// 上傳期間有新訊息時這次先不發，交給下次讀取處理（可能是換文案或撤回）
async function confirmApproval(config, post, now) {
	if (config.discord.state === 'off') {
		return true;
	}
	const { review, discord } = post.status;
	if (config.discord.state !== 'on' || !discord || !discord.messageId || discord.version !== review.version || discord.hold) {
		return false;
	}
	let state;
	try {
		state = readDiscordState();
	} catch (error) {
		return false;
	}
	let isConfirmed = false;
	try {
		const call = makeDiscordClient(config, state, 30 * 1000);
		const recent = state.after ? await call('GET', `channels/${config.discord.channel}/messages?after=${state.after}&limit=100`) : null;
		const isQuiet = Array.isArray(recent) && recent.length < 100
			&& !recent.some((message) => message && message.author && message.author.id === config.discord.user);
		if (isQuiet) {
			const { chosen } = await readChosen(call, config, discord.messageId);
			isConfirmed = chosen.has(EMOJIS.approve) && !chosen.has(EMOJIS.skip) && !chosen.has(EMOJIS.reject);
		}
	} catch (error) {
		isConfirmed = false;
	}
	try {
		saveDiscordState(state); // 只會更新 429 的等待時間
	} catch (error) {
		// 不影響結果
	}
	return isConfirmed;
}

// 試跑時手動執行：只測試連線和權限，不送審
async function testDiscord(config) {
	if (config.discord.state === 'invalid') {
		return [describeDiscordProblem() || 'Discord 設定不完整'];
	}
	const call = makeDiscordClient(config, { blockedUntil: 0 }, 60 * 1000);
	const channel = config.discord.channel;
	try {
		const me = await call('GET', 'users/@me');
		if (me.id === config.discord.user) {
			return ['Discord 連線測試失敗：.env 的 DISCORD_USER_ID 填成 Bot 自己的 ID，請改成你自己的使用者 ID'];
		}
		const info = await call('GET', `channels/${channel}`);
		const message = await call('POST', `channels/${channel}/messages`, {
			json: {
				content: `<@${config.discord.user}> 🔧 試跑：Discord 連線測試成功（Bot「${me.username}」、頻道「#${info.name}」）。試跑模式不會送審或發文，這則訊息可以刪除。`,
				allowed_mentions: { users: [config.discord.user] },
			},
		});
		await addReaction(call, config, message.id, EMOJIS.approve);
		return [`Discord 連線測試成功：已在「#${info.name}」貼出測試訊息`];
	} catch (error) {
		return [`Discord 連線測試失敗：${error.message}`];
	}
}
