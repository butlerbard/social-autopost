// ---------- Discord 審核和通知（dev/build.js 會把這段放進 main.js 的「開始執行」之前） ----------
// 每個素材資料夾在論壇頻道有一則論壇貼文：第一則訊息是送審訊息，新版本貼在同一則論壇貼文裡，標籤表示狀態。
// 不屬於某一篇的通知（素材不足等）貼在提醒用的文字頻道。n8n 定時讀取圖示和訊息，不需要對外網址。
// 每次讀取都依「目前」的圖示重新決定通過與否；discord.seen 和 discord.decision 只用來判斷要不要回覆，避免重複。
// 發布前會再讀一次該篇的圖示和新訊息，讀不到就不發布新貼文；送出訊息失敗不影響發布。
// Bot 不鎖定論壇貼文：鎖定後 Bot 無法再回覆、改標籤或解除鎖定（2026-12-22 實測）。

const FORUM_TAGS = { pending: '待審核', approved: '已通過', published: '已發佈', skipped: '不發佈', attention: '需要處理' };
const MAX_THREAD_PAGES = 3; // 每則論壇貼文每次最多讀 300 則新訊息，其餘下次再讀
const MAX_THREAD_UPDATES = 10; // 每次執行最多更新標籤、標題的論壇貼文數
const ARCHIVE_MINUTES = 10080; // 論壇貼文 7 天沒有動靜才自動封存
const DISCORD_EPOCH = 1420070400000;

const isDiscordId = (value) => typeof value === 'string' && /^\d{15,25}$/.test(value);
const threadOf = (post) => (post.status.discord && isDiscordId(post.status.discord.threadId) ? post.status.discord.threadId : '');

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
		after: text(state.after), // 提醒頻道已讀到的最後一則訊息；論壇貼文的讀取進度記在各篇的 status.json
		botId: text(state.botId),
		outbox: Array.isArray(state.outbox) ? state.outbox.filter((item) => item && typeof item.text === 'string') : [],
		sent: Array.isArray(state.sent) ? state.sent.filter((key) => typeof key === 'string') : [], // 已排入的通知，同一件事只通知一次
		blockedUntil: Number(state.blockedUntil) || 0, // Discord 要求等待（429）到這個時間
		readError: text(state.readError),
		sendError: text(state.sendError),
		warning: text(state.warning), // 不影響審核的設定問題，例如論壇缺少標籤
		// 各論壇貼文上次讀完的時間；次數不夠時，久沒讀的先讀，每一篇都輪得到
		lastRead: state.lastRead && typeof state.lastRead === 'object' && !Array.isArray(state.lastRead)
			? Object.fromEntries(Object.entries(state.lastRead).filter(([id, time]) => isDiscordId(id) && Number.isFinite(time)))
			: {},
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
		return 'Discord 設定不完整：.env 的 DISCORD_BOT_TOKEN、DISCORD_CHANNEL_ID（提醒用的文字頻道）、DISCORD_FORUM_ID（審核用的論壇頻道）、DISCORD_USER_ID 都要填（ID 是一長串數字，兩個頻道不能相同），修正前不會發布新貼文';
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
	return [state.sendError && `送出訊息失敗，下次再試：${state.sendError}`, state.warning].filter(Boolean).join('；');
}

// ---------- 通知：先存進 .discord.json，由「讀取 Discord 回應」送出。發布和送審都不等 Discord ----------
// item：{ key 或 keys, text, post }；有論壇貼文的貼在那一篇，沒有的貼在提醒頻道。text 可以是函式，收到還沒通知過的 key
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
			const thread = item.post ? threadOf(item.post) : '';
			state.outbox.push({ keys: fresh, text, thread, name: item.post ? item.post.name : '', replyTo: '', mention: true });
		}
		saveDiscordState(state);
	} catch (error) {
		// 通知存不進去只會少一則訊息，不影響發布
	}
}

// 問題解決後忘掉通知紀錄（key 以 prefix 開頭的），同樣的問題再發生時會再通知
function forgetNotices(prefix) {
	if (config.dryRun || config.discord.state !== 'on') {
		return;
	}
	try {
		const state = readDiscordState();
		const kept = state.sent.filter((key) => !key.startsWith(prefix));
		if (kept.length !== state.sent.length) {
			state.sent = kept;
			saveDiscordState(state);
		}
	} catch (error) {
		// 忘不掉只會讓同樣的問題下次不再通知
	}
}

function describeDay(date) {
	const [, month, day] = date.split('-').map(Number);
	const weekday = '日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()];
	return `${month}/${day}（${weekday}）`;
}

function describeDate(date) {
	const time = `${String(Math.floor(config.minutes / 60)).padStart(2, '0')}:${String(config.minutes % 60).padStart(2, '0')}`;
	return `${describeDay(date)}${time}`;
}

const DIVIDER = '\n-\n';

// 依句號分句；括號和引號裡的句號不算
function splitSentences(text) {
	const parts = [''];
	let depth = 0;
	for (const char of text) {
		parts[parts.length - 1] += char;
		if ('「『（'.includes(char)) depth += 1;
		if ('」』）'.includes(char)) depth = Math.max(0, depth - 1);
		if (char === '。' && !depth) parts.push('');
	}
	return parts.map((part) => part.trim()).filter(Boolean);
}

// 通知和回覆送出前統一排版：第一行（或第一句）是粗體標題，用「-」隔開，其餘一句一行
// 只有一句的照原樣；已經自己用「-」分段的不再處理
function layoutText(text) {
	if (text.includes(DIVIDER)) {
		return text;
	}
	const parts = text.includes('\n') ? text.split('\n') : splitSentences(text);
	if (parts.length < 2) {
		return text;
	}
	return `**${parts[0].replace(/。$/, '')}**${DIVIDER}${parts.slice(1).join('\n')}`;
}

// 到發文時間仍未審核提醒一次；整週沒通過、素材被改、重複、過期也各通知一次
function queueReviewNotices(posts, now) {
	const items = [];
	for (const post of posts) {
		const { id, schedule, review } = post.status;
		const key = id || post.name;
		if (post.duplicateOf) {
			items.push({ post, key: `duplicate:${key}:${post.name}`, text: `「${post.name}」和「${post.duplicateOf}」是同一篇（可能是複製的資料夾），兩篇都先停下，請移走多餘的那份。` });
		}
		if (post.missedWeek) {
			const reason = post.missedApproved ? '已通過，但到補發期限都沒有發出（可能是電腦沒開或 n8n 沒在執行）' : '沒有通過審核，沒有發布';
			items.push({ post, key: `missed:${key}:${post.missedWeek}`, text: `「${post.name}」預定 ${describeDate(post.missedWeek)} 的那一次${reason}，已重新排隊。` });
		}
		if (post.resubmitted && !post.isSaveFailed) {
			items.push({ post, key: `changed:${key}:${post.resubmitted}`, text: `「${post.name}」通過後素材被修改，已停止發布並重新送審，請在新的送審訊息按 ✅。` });
		}
		if (post.materialProblem && review && review.approved === review.version) {
			items.push({ post, key: `broken:${key}:${review.version}`, text: `「${post.name}」通過後素材有問題：${post.materialProblem}。這篇不會發布，修好後會重新送審。` });
		}
		if (post.problem) {
			continue;
		}
		const { label, note } = classify(post, now);
		if (label === '已過期') {
			items.push({ post, key: `${label}:${key}:${review ? review.version : 0}`, text: `「${post.name}」${label}：${note}` });
		}
		if (label === '待審核' && schedule && schedule.date && isDue(post, now, config)) {
			const limit = schedule.kind === 'weekly' && schedule.week ? `到 ${describeDate(addDays(slotEnd(schedule.week), -1)).slice(0, -5)} 23:59 仍未通過，這次就不發。` : '';
			items.push({
				post,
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
	notify([{ post, key: `result:${id}:${attempts}`, text }]);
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
		return '找不到頻道或論壇貼文，請確認 .env 的 DISCORD_CHANNEL_ID 和 DISCORD_FORUM_ID';
	}
	if (code === 10008) {
		return '訊息已被刪除';
	}
	if (status === 403 || code === 50001 || code === 50013) {
		return 'Bot 的權限不足（或論壇貼文被鎖定），兩個頻道都需要：檢視頻道、傳送訊息（論壇叫「建立貼文」）、在討論串中傳送訊息、嵌入連結、附加檔案、讀取訊息歷史、新增反應';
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
				const channelId = apiPath.startsWith('channels/') ? apiPath.split('/')[1] : '';
				fail(describeDiscordError(status, data), {
					status,
					code: data && data.code,
					retryAfter,
					isGlobal: Boolean(data && data.global),
					channelId,
					uncertain: status >= 500,
				});
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`Discord 連線失敗：${error.message}`, { uncertain: true }));
		request.end(body);
	});
}

// 限制每次執行的時間和次數；429 等待時間短才重試，長的記下來，期間不再呼叫
// options.soft：只限制這一則論壇貼文的 429（例如改標題 10 分鐘只能 2 次），不讓整個 Discord 停下來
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
				throw Object.assign(local('這次呼叫 Discord 的時間或次數已用完，下次再繼續'), { exhausted: true });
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
					if (options && options.soft && !error.isGlobal) {
						error.softLimited = true;
						throw error;
					}
					state.blockedUntil = Date.now() + error.retryAfter * 1000;
				}
				throw error;
			}
		}
	};
}

// 整個 Discord 都無法使用的錯誤；其他錯誤只影響那一則訊息或那一篇
// 找不到的是論壇貼文（不是 .env 設定的兩個頻道）時，只影響那一篇
function isFatal(error) {
	const isSettingMissing = error.code === 10003 && [config.discord.channel, config.discord.forum].includes(error.channelId);
	return Boolean(error.local) || error.status === 401 || (error.status === 429 && !error.softLimited) || isSettingMissing
		|| (error.uncertain && !error.status);
}

const isThreadGone = (error) => error.code === 10003 && !isFatal(error);
const isLockedOrDenied = (error) => error.status === 403 || error.code === 50001 || error.code === 50013;
const compareId = (a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
const timeOfId = (id) => Number(BigInt(id) >> 22n) + DISCORD_EPOCH;
const stripVariation = (text) => String(text || '').replace(/\uFE0F/g, '');
const findEmoji = (name) => Object.values(EMOJIS).find((emoji) => stripVariation(emoji) === stripVariation(name)) || '';
const REVIEW_EMOJIS = [EMOJIS.approve, EMOJIS.skip, EMOJIS.reject, EMOJIS.redo];

// 換新的送審訊息時，沿用論壇貼文的資料（不換論壇貼文時）；舊的送審訊息編號留在 old，最多 20 則
function carryThread(discord, keepThread = true) {
	const old = [...(Array.isArray(discord.old) ? discord.old : []), ...(discord.messageId ? [discord.messageId] : [])].slice(-20);
	const result = { old };
	if (Number.isInteger(discord.keepReject)) {
		result.keepReject = discord.keepReject;
	}
	if (keepThread && isDiscordId(discord.threadId)) {
		for (const key of ['threadId', 'after', 'title', 'tag', 'titleRetryAt', 'tagRetryAt']) {
			if (discord[key] !== undefined) {
				result[key] = discord[key];
			}
		}
	}
	return result;
}

// 論壇貼文的標題：預定日期加資料夾名稱，例如「12/31 社區導覽」；指定日期的標記不重複寫
function titleOf(post) {
	const { schedule } = post.status;
	const name = post.tag && post.tag.kind === 'fixed' ? post.name.replace(TAG_FULL, ' ').replace(/\s+/g, ' ').trim() || post.name : post.name;
	const date = schedule && schedule.date ? `${Number(schedule.date.slice(5, 7))}/${Number(schedule.date.slice(8, 10))} ` : '';
	return `${date}${name}`.slice(0, 100);
}

async function addReaction(call, channelId, messageId, emoji) {
	const at = `channels/${channelId}/messages/${messageId}/reactions/`;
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

// 拿掉 Bot 在舊版送審訊息上的圖示，避免按錯；使用者按的拿不掉，但舊版的圖示一律不算
async function removeOwnReactions(call, channelId, messageId) {
	for (const emoji of REVIEW_EMOJIS) {
		const at = `channels/${channelId}/messages/${messageId}/reactions/`;
		try {
			await call('DELETE', `${at}${encodeURIComponent(emoji)}/@me`);
		} catch (error) {
			if (isFatal(error)) {
				throw error;
			}
			if (error.code === 10014 && emoji.includes('\uFE0F')) {
				await call('DELETE', `${at}${encodeURIComponent(stripVariation(emoji))}/@me`).catch((retryError) => {
					if (isFatal(retryError)) {
						throw retryError;
					}
				});
			}
			if (error.code === 10008 || isThreadGone(error)) {
				return;
			}
		}
		await wait(300);
	}
}

// ---------- 兩個頻道的設定 ----------
async function readForum(call, config) {
	const forum = await call('GET', `channels/${config.discord.forum}`);
	if (!forum || forum.type !== 15) {
		throw Object.assign(new Error('.env 的 DISCORD_FORUM_ID 不是論壇頻道，請填「社群貼文審核」論壇的頻道 ID'), { local: true });
	}
	const tags = new Map((Array.isArray(forum.available_tags) ? forum.available_tags : [])
		.filter((tag) => tag && typeof tag.name === 'string' && isDiscordId(String(tag.id)))
		.map((tag) => [tag.name.trim(), String(tag.id)]));
	return { id: String(forum.id), name: forum.name || '', guildId: String(forum.guild_id || ''), tags };
}

async function readNoticeChannel(call, config) {
	const info = await call('GET', `channels/${config.discord.channel}`);
	if (!info || ![0, 5].includes(info.type)) {
		throw Object.assign(new Error('.env 的 DISCORD_CHANNEL_ID 要填提醒用的文字頻道（社群貼文提醒），不是論壇、論壇貼文或分類'), { local: true });
	}
	return info || {};
}

function describeMissingTags(forum) {
	const missing = Object.values(FORUM_TAGS).filter((name) => !forum.tags.has(name));
	return missing.length ? `論壇缺少標籤：${missing.join('、')}，請到論壇頻道設定新增（名稱要完全相同）。缺少時只是不顯示狀態，不影響審核` : '';
}

// ---------- 讀取圖示 ----------
function isReviewing(post, now) {
	const { review, discord } = post.status;
	return !post.problem && Boolean(review) && Boolean(discord) && isDiscordId(discord.threadId) && isDiscordId(discord.messageId)
		&& discord.version === review.version && !isStarted(post) && !isStopped(post) && now <= post.expiresAt;
}

function approvedText(post, now) {
	const { schedule } = post.status;
	if (schedule.kind === 'weekly' && schedule.week && now >= toTime(slotEnd(schedule.week))) {
		return '已通過。原本那一次的補發期限已經過了，會排到之後的發文日，日期可在總覽查看。';
	}
	if (!schedule.date) {
		return '已通過，排到日期後就會發布，日期可在總覽查看。';
	}
	if (now >= toTime(schedule.date, config.minutes)) {
		return '已通過，會在下次檢查時發布（預設每小時 30 分檢查一次）。';
	}
	return `已通過，預計 ${describeDate(schedule.date)} 發布。`;
}

const ABANDONED_HINT = '這篇已放棄（❌），這次沒有處理。要用這篇，請先取消 ❌。';

// chosen：使用者本人目前按的圖示。每次都依目前的圖示決定通過與否，只有決定改變時才回覆
function changeDecision(post, chosen, state, now) {
	const { review, schedule, discord } = post.status;
	const seen = new Set(Array.isArray(discord.seen) ? discord.seen : []);
	const added = [...chosen].filter((emoji) => !seen.has(emoji));
	const isChanged = added.length > 0 || [...seen].some((emoji) => !chosen.has(emoji));
	const decisive = [EMOJIS.approve, EMOJIS.skip, EMOJIS.reject].filter((emoji) => chosen.has(emoji));
	// 讀不到回覆而暫停的：暫停後第一次讀到的圖示只當基準，之後 ✅ ⏭️ ❌ 有變化才解除
	let isHoldChanged = false;
	// 還在等 AI 重寫的，圖示怎麼變都不解除暫停
	const isWaitingRewrite = hasPendingRewrite(post) || !sameCards(post);
	if (discord.hold) {
		if (typeof discord.holdBase !== 'string') {
			discord.holdBase = decisive.join('');
			isHoldChanged = true;
		} else if (discord.holdBase !== decisive.join('') && !isWaitingRewrite) {
			delete discord.hold;
			delete discord.holdBase;
			isHoldChanged = true;
		}
	}
	// 放棄後重新貼出的送審訊息：按了 ✅ ⏭️ ❌ 任一個才改用新訊息上的圖示；舊版本留下的記號直接清掉
	let wasKept = false;
	if (discord.keepReject !== undefined && (discord.keepReject !== review.version || decisive.length)) {
		wasKept = discord.keepReject === review.version;
		delete discord.keepReject;
		isHoldChanged = true;
	}
	// 只按 ❌（放棄貼文）：不會發布，所以解除暫停，排隊中的 AI 重寫要求也取消，不呼叫 Gemini
	const isAbandon = decisive.length === 1 && decisive[0] === EMOJIS.reject && !isStarted(post);
	if (isAbandon) {
		if (discord.hold) {
			delete discord.hold;
			delete discord.holdBase;
			isHoldChanged = true;
		}
		if (isValidAi(post.status.ai) && post.status.ai.request) {
			delete post.status.ai.request;
			isHoldChanged = true;
		}
	}
	const names = { [EMOJIS.approve]: 'approve', [EMOJIS.skip]: 'skip', [EMOJIS.reject]: 'reject' };
	let decision = decisive.length > 1 ? 'conflict' : names[decisive[0]] || '';
	if (discord.hold) {
		decision = 'hold';
	}
	// 文案有 Discord 代碼的不能通過（在 Discord 上看起來正常，使用者不容易發現）
	const code = decision === 'approve' && !isStarted(post) && DISCORD_CODE.exec(post.caption || '');
	if (code) {
		decision = 'code';
	}
	const before = discord.decision || '';
	const approved = decision === 'approve' ? review.version : null;
	const replies = [];
	const isDirty = isChanged || isHoldChanged || decision !== before || review.approved !== approved;

	review.approved = approved;
	if (decision !== before) {
		const reply = post.status.evergreen && !isStarted(post) && fillDecision(post, code ? 'approve' : decision, now); // 有代碼時也先恢復空檔，才能用「全文：」修正
		if (code && !(post.status.evergreen && post.status.evergreen.released)) {
			replies.push(`還不能通過，文案裡有 Discord 的特殊代碼（${code[0]}），發到 FB、IG 會變成看不懂的文字。請用「全文：」重新貼一次完整文案，再到新的送審訊息按 ✅。`);
		} else if (reply) {
			replies.push(reply);
		} else if (decision === 'conflict') {
			replies.push(`同時有 ${decisive.join(' ')}，我不確定要怎麼做，這篇先不發布。請只留一個圖示。`);
		} else if (decision === 'approve') {
			replies.push(approvedText(post, now));
		} else if (decision === 'skip') {
			// 讓出的空檔記在 schedule.skip，之後只排到更晚的空檔（同一週後面的發文日也可以）；取消 ⏭️ 也不會排回去
			if (schedule.kind === 'weekly' && schedule.week) {
				schedule.skip = schedule.week;
				Object.assign(schedule, { date: '', week: '' });
			}
			replies.push('好的，這次不發，素材留到之後的發文日。之後要發布時，請取消 ⏭️ 再按 ✅。');
		} else if (decision === 'reject' && wasKept) {
			// 在重新貼出的訊息按 ❌：本來就是放棄，不再回覆
		} else if (decision === 'reject') {
			replies.push(isStarted(post)
				? '這篇已經開始發布，無法放棄。已公開的貼文要刪除，請到 FB、IG 自行刪除。'
				: '已放棄這篇，不會排程也不會發布，素材保留在資料夾。要恢復請取消 ❌。');
		} else if (decision === '' && before === 'approve') {
			replies.push('已撤回通過，這篇不會發布。');
		} else if (decision === '' && before === 'reject') {
			replies.push('已恢復這篇，回到待審核（素材有修改的話，會貼出新版本重新送審）。要發布請按 ✅。');
		}
	}
	discord.seen = [...chosen].sort();
	discord.decision = decision;
	// 🔄 請 AI 換一種寫法：暫停這篇並記下要求，和已讀的圖示一起存檔，中斷時不會漏掉
	const isRedo = added.includes(EMOJIS.redo) && !isStarted(post);
	if (isRedo && isAbandoned(post)) {
		replies.push(ABANDONED_HINT);
	} else if (isRedo) {
		replies.push(markRewrite(post, 'redo', ''));
	}
	if (isDirty || isRedo) {
		saveStatus(post);
	}
	for (const text of replies) {
		state.outbox.push({ text, thread: discord.threadId, name: post.name, replyTo: discord.messageId, mention: false });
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
async function readChosen(call, config, channelId, messageId) {
	const at = `channels/${channelId}/messages/${messageId}`;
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
		result = await readChosen(call, config, discord.threadId, discord.messageId);
	} catch (error) {
		const isMessageGone = error.code === 10008;
		if (!isMessageGone && !isThreadGone(error)) {
			throw error;
		}
		// 送審訊息或整則論壇貼文被刪除：沒有通過的證據，撤回並重新貼一次；已放棄的維持放棄
		const keepReject = isAbandoned(post) ? post.status.review.version : undefined;
		post.status.review.approved = null;
		post.status.discord = { ...carryThread(discord, isMessageGone), lost: true, ...(keepReject ? { keepReject } : {}) };
		saveStatus(post);
		return;
	}
	const { chosen, mine } = result;
	const missing = REVIEW_EMOJIS.filter((emoji) => !mine.has(emoji));
	if (missing.length) {
		fix.push({ channel: discord.threadId, id: discord.messageId, missing });
	}
	changeDecision(post, chosen, state, now);
}

// ---------- 讀取訊息 ----------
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
	if (old.cardVersion) review.cardVersion = old.cardVersion;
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
		status.review = review;
		status.discord = carryThread(status.discord || {});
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

// 暫停這篇：不沿用原本的 ✅，取消再按一次 ✅ 或重新輸入「全文：」才解除。存不進去時往外丟，這次讀取算沒讀完
function holdPost(post) {
	const { review, discord } = post.status;
	Object.assign(discord, { hold: true, decision: 'hold' });
	delete discord.holdBase;
	review.approved = null;
	saveStatus(post);
}

function replyWithFullText(post, text, now) {
	let reason = '';
	if (!text) {
		reason = '「全文：」後面沒有文案';
	} else if (text.includes('\uFFFD')) {
		reason = '文案有無法辨識的字元';
	} else {
		reason = findCaptionProblem(text);
	}
	if (!reason) {
		let isSame = false;
		try {
			isSame = isSameAsCopy(post);
		} catch (error) {
			reason = `素材暫時無法讀取（${error.message}）`;
		}
		if (!reason && !isSame) {
			return '資料夾裡的素材剛被修改，會重新送審，請在新的送審訊息貼出後再輸入。';
		}
	}
	if (!reason) {
		try {
			reviseCaption(post, text, now);
			return '✅ 已換成你的文案。新的送審訊息稍後會貼在這裡，請在新訊息按 ✅。';
		} catch (error) {
			reason = `無法儲存（${error.message}）`;
		}
	}
	// 你要換文案卻沒換成：不能照原本的文案發布
	holdPost(post);
	return `沒有換文案：${reason}。為了安全，這篇先不發布；請重新輸入「全文：」，或取消再按一次 ✅ 沿用原本的文案。`;
}

// 上次貼送審訊息時中斷、還沒記下編號的，讀到這則訊息時補記
function adoptReview(message, group) {
	const lines = typeof message.content === 'string' ? message.content.split('\n') : [];
	for (const post of group) {
		const { id, review, discord } = post.status;
		if (!discord.sending || !review || discord.sending.version !== review.version || post.problem) {
			continue;
		}
		if (lines.includes(`#${id}-v${review.version}`)) {
			post.status.discord = { ...carryThread(discord), messageId: message.id, version: review.version, seen: [], decision: '' };
			saveStatus(post);
		}
	}
}

// Discord 的內部代碼：頻道 <#數字>、提到的人或身分組 <@數字>、自訂表情 <:名稱:數字>。發到 FB、IG 會變成看不懂的文字
const DISCORD_CODE = /<(?:#|@[!&]?|a?:\w+:)\d+>/;

// 輸入的 hashtag 和頻道或分類同名時，Discord 會換成 <#數字>，這裡換回 #名稱；查不到的留著，由後面擋下
// 連線失敗時往外丟，這則訊息下次再讀
async function restoreTags(call, content, post, context) {
	if (!/<#\d+>/.test(content)) {
		return content;
	}
	if (!context.channels) {
		try {
			const list = await call('GET', `guilds/${context.guildId}/channels`);
			context.channels = new Map((Array.isArray(list) ? list : []).map((item) => [String(item.id), item.name]));
		} catch (error) {
			if (error.status !== 403 && error.status !== 404) {
				throw error;
			}
			context.channels = new Map();
		}
	}
	// 文字頻道的名稱一律小寫，原文或計畫設定有同樣的標籤時照那個大小寫
	const known = [...tagsIn(post.caption || ''), ...(project ? [...project.fixed, ...project.optional].map((tag) => tag.slice(1)) : [])];
	return content.replace(/<#(\d+)>/g, (code, id) => {
		const name = context.channels.get(id);
		return name ? `#${known.find((tag) => tag.toLowerCase() === name.toLowerCase()) || name}` : code;
	});
}

// 論壇貼文裡的訊息一律當成對這一篇的回應，不用按「回覆」
function handleThreadMessage(message, threadId, group, context) {
	const { config, now, state } = context;
	if (!message.author) {
		return;
	}
	if (message.author.id === state.botId) {
		adoptReview(message, group);
		return;
	}
	if (message.author.id !== config.discord.user) {
		return; // 只接受使用者本人；其他人的訊息略過
	}
	const post = group[0];
	const reply = (text) => state.outbox.push({ text, thread: threadId, name: post.name, replyTo: message.id, mention: false });
	// 說明類的回覆有上限，避免洗版；換文案、暫停等審核動作一律處理
	const answer = (text) => {
		if (context.answers < MAX_DISCORD_SENDS) {
			context.answers += 1;
			reply(text);
		}
	};
	const content = typeof message.content === 'string' ? message.content : '';
	if (post.problem) {
		// 複製的資料夾：兩份都暫停，移走一份後也要重新確認，不沿用之前的 ✅
		group.forEach(holdPost);
		reply(`「${post.name}」目前有問題：${post.problem}。這篇先停下，這則訊息沒有處理；問題解決後請重新輸入，或取消再按一次 ✅。`);
		return;
	}
	const { review, discord } = post.status;
	const reference = message.message_reference ? message.message_reference.message_id : '';
	// 在最新的送審訊息之後輸入、而且沒有回覆舊版的，才算這一版的回應
	const isCurrent = isDiscordId(discord.messageId) && discord.version === review.version
		&& compareId(message.id, discord.messageId) > 0 && !(reference && reference !== discord.messageId && (discord.old || []).includes(reference));
	const isDone = isStarted(post);
	if (isCurrent && isAbandoned(post)) {
		// 放棄的貼文不會發布：不暫停、不請 AI 重寫、不換文案（不用掉重寫次數）
		answer(ABANDONED_HINT);
		return;
	}
	if (isCurrent && !isDone && post.status.evergreen && post.status.evergreen.released) {
		// 讓出空檔的補位貼文：改了也排不進去，會卡在等新版送審
		answer('這篇主題圖卡已取消發文，這次沒有處理。要修改，請先取消 ⏭️ 再按 ✅ 恢復，再重新輸入。');
		return;
	}
	if (!content.trim() && !(message.attachments || []).length) {
		if (isCurrent && !isDone) {
			// 讀不到使用者對這篇的回覆，不能假設沒有要修改：先暫停，重新按圖示或回覆後解除
			holdPost(post);
			reply(`${INTENT_HINT}為了安全，這篇先不發布；修正後請取消再按一次 ✅，或重新輸入「全文：」。`);
		} else {
			answer(INTENT_HINT);
		}
	} else if (isDone) {
		answer(`「${post.name}」已經開始發布，不能再修改。`);
	} else if (!isCurrent) {
		answer(isDiscordId(discord.messageId) && discord.version === review.version
			? '這則是對舊版送審訊息的回應，沒有處理。請看最新的送審訊息後重新輸入。'
			: '新版的送審訊息還沒貼出，這則沒有處理。請等新的送審訊息出現後再輸入。');
	} else if (DISCORD_CODE.test(content)) {
		holdPost(post);
		reply(`這則訊息沒有處理，裡面有 Discord 的特殊代碼（${DISCORD_CODE.exec(content)[0]}），發到 FB、IG 會變成看不懂的文字。請拿掉提到的人、頻道或自訂表情後重新輸入。這段期間這篇不會發布；要沿用原本的內容，請取消再按一次 ✅。`);
	} else {
		// 一般貼文只攔下明確的圖卡指令，其他「圖卡…」開頭的留言照舊當成修改意見
		if (post.useCards ? /^\s*圖卡/.test(content) : /^\s*圖卡\s*[0-9０-９]+\s*(標題|內文)\s*[：:]/.test(content)) {
			reply(editCards(post, content));
			return;
		}
		const full = /^\s*全文\s*[：:]/.exec(content);
		if (!full) {
			reply(requestRewrite(post, 'opinion', content.trim().slice(0, 1000)));
			return;
		}
		reply(replyWithFullText(post, content.slice(full[0].length).trim(), now));
	}
}

function loseThread(group) {
	for (const post of group) {
		const keepReject = isAbandoned(post) ? post.status.review.version : undefined;
		if (!isStarted(post)) {
			post.status.review.approved = null;
		}
		post.status.discord = { ...carryThread(post.status.discord, false), lost: true, ...(keepReject ? { keepReject } : {}) };
		saveStatus(post);
	}
}

// 依訊息編號順序處理一則論壇貼文的新訊息；全部讀完才回傳 true，還沒讀完的下次接著讀
// 讀取進度在處理每則訊息前先記在 status.json 的 discord.after，換文案時會一起存檔，中斷後不會重複處理
async function readThread(call, threadId, group, context) {
	const cursors = group.map((post) => post.status.discord.after).filter(isDiscordId).sort(compareId);
	let after = cursors[0] || group[0].status.discord.messageId || threadId;
	const setCursor = (id) => {
		for (const post of group) {
			if (post.status.discord) {
				post.status.discord.after = id;
			}
		}
	};
	const before = group.map((post) => JSON.stringify(post.status.discord));
	try {
		for (let page = 0; page < MAX_THREAD_PAGES; page++) {
			const batch = (await call('GET', `channels/${threadId}/messages?after=${after}&limit=100`))
				.filter((message) => message && isDiscordId(message.id) && compareId(message.id, after) > 0)
				.sort((a, b) => compareId(a.id, b.id));
			for (const message of batch) {
				if (message.author && message.author.id === context.config.discord.user && typeof message.content === 'string') {
					message.content = await restoreTags(call, message.content, group[0], context);
				}
				setCursor(message.id);
				handleThreadMessage(message, threadId, group, context);
				after = message.id;
			}
			if (batch.length < 100) {
				return true;
			}
		}
		return false;
	} finally {
		group.filter((post, index) => post.status.discord && JSON.stringify(post.status.discord) !== before[index]).forEach(saveStatus);
	}
}

// 只讀還在審核中的論壇貼文（已開始發布、停止重試、過期的不讀），避免篇數多時用完呼叫次數
// 同一則論壇貼文可能對應兩個資料夾（複製的資料夾），一起處理
// 回傳沒讀完的論壇貼文：那幾篇這次不發新貼文，其他篇不受影響
async function readThreads(call, posts, context, notes) {
	const groups = new Map();
	for (const post of posts) {
		const threadId = threadOf(post);
		const isActive = !isStarted(post) && !isStopped(post) && context.now <= post.expiresAt;
		if (!threadId || !post.status.review || (post.problem && !post.duplicateOf) || !isActive) {
			continue;
		}
		groups.set(threadId, [...(groups.get(threadId) || []), post]);
	}
	const unread = new Set();
	const list = [...groups];
	for (const [index, [threadId, group]] of list.entries()) {
		try {
			if (await readThread(call, threadId, group, context)) {
				context.state.lastRead[threadId] = context.now;
			} else {
				unread.add(threadId);
				notes.push(`「${group[0].name}」的論壇貼文新訊息太多，這次沒讀完，下次接著讀，讀完前不發布這篇`);
			}
		} catch (error) {
			// 次數用完：還沒讀的這幾篇這次不發布，下次先讀；其他篇照常（先讀的是快要發布的）
			if (error.exhausted) {
				list.slice(index).forEach(([id]) => unread.add(id));
				notes.push(`呼叫 Discord 的次數不夠，還有 ${list.length - index} 篇論壇貼文這次沒讀，下次接著讀，讀完前不發布這幾篇`);
				break;
			}
			if (isFatal(error)) {
				throw error;
			}
			if (isThreadGone(error)) {
				loseThread(group); // 論壇貼文被刪除：撤回通過，重新開一則
				continue;
			}
			unread.add(threadId);
			notes.push(`「${group[0].name}」的論壇貼文讀取失敗，這次不發布這篇：${error.message}`);
		}
	}
	return unread;
}

// 提醒頻道只放通知；在這裡輸入的訊息不處理，請使用者到論壇貼文輸入
async function readNoticeMessages(call, config, context) {
	const { state } = context;
	const channel = config.discord.channel;
	if (!state.after) {
		const [latest] = await call('GET', `channels/${channel}/messages?limit=1`);
		state.after = latest ? latest.id : '0';
		return;
	}
	for (let page = 0; page < 20; page++) {
		const batch = (await call('GET', `channels/${channel}/messages?after=${state.after}&limit=100`))
			.filter((message) => message && isDiscordId(message.id) && compareId(message.id, state.after) > 0)
			.sort((a, b) => compareId(a.id, b.id));
		for (const message of batch) {
			state.after = message.id;
			if (message.author && message.author.id === config.discord.user && context.answers < MAX_DISCORD_SENDS) {
				context.answers += 1;
				state.outbox.push({ text: '這個頻道只放通知，訊息不會處理。審核和換文案請到審核論壇裡那一篇的論壇貼文輸入。', thread: '', replyTo: message.id, mention: false });
			}
		}
		if (batch.length < 100) {
			return;
		}
	}
}

// 貼出論壇貼文後中斷、還沒記下編號的：在論壇找 Bot 在送出前後開的貼文，看第一則訊息的標記
// 回傳 found（找到）、missing（確定沒有，可以重開）或 unknown（沒辦法確認，先不重開，避免同一篇有兩則論壇貼文）
async function listForumThreads(call, forum) {
	const threads = [];
	const active = await call('GET', `guilds/${forum.guildId}/threads/active`);
	threads.push(...(active && Array.isArray(active.threads) ? active.threads : []));
	// 封存的依封存時間由新到舊分頁，最多讀 3 頁；還有下一頁就算沒找完
	let before = '';
	for (let page = 0; page < 3; page++) {
		const archived = await call('GET', `channels/${forum.id}/threads/archived/public?limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`);
		const list = archived && Array.isArray(archived.threads) ? archived.threads : [];
		threads.push(...list);
		const last = list[list.length - 1];
		before = last && last.thread_metadata ? last.thread_metadata.archive_timestamp : '';
		if (!archived || !archived.has_more || !before) {
			return { threads, isComplete: true };
		}
	}
	return { threads, isComplete: false };
}

async function findSentThread(call, forum, state, marker, since) {
	let listed;
	try {
		listed = await listForumThreads(call, forum);
	} catch (error) {
		if (isFatal(error)) {
			throw error;
		}
		return { result: 'unknown' };
	}
	const threads = listed.threads
		.filter((thread) => thread && isDiscordId(thread.id) && thread.parent_id === forum.id && thread.owner_id === state.botId
			&& timeOfId(thread.id) >= since - MINUTE && timeOfId(thread.id) <= since + 15 * MINUTE);
	if (threads.length > 10) {
		return { result: 'unknown' };
	}
	for (const thread of threads) {
		let message;
		try {
			message = await call('GET', `channels/${thread.id}/messages/${thread.id}`);
		} catch (error) {
			if (isFatal(error)) {
				throw error;
			}
			if (error.code === 10008 || isThreadGone(error)) {
				continue;
			}
			return { result: 'unknown' };
		}
		if (message && typeof message.content === 'string' && message.content.split('\n').includes(marker)) {
			return { result: 'found', thread, message };
		}
	}
	return { result: listed.isComplete ? 'missing' : 'unknown' };
}

async function recoverThreads(call, posts, forum, state) {
	for (const post of posts) {
		const { id, review, discord } = post.status;
		if (post.problem || !review || !discord || threadOf(post) || !discord.sending || discord.sending.version !== review.version) {
			continue;
		}
		const found = await findSentThread(call, forum, state, `#${id}-v${review.version}`, Number(discord.sending.time) || 0);
		post.isRecovering = found.result === 'unknown';
		if (found.result === 'found') {
			post.status.discord = {
				...carryThread(discord, false),
				threadId: found.thread.id,
				after: found.message.id,
				title: found.thread.name || '',
				messageId: found.message.id,
				version: review.version,
				seen: [],
				decision: '',
			};
			saveStatus(post);
		}
	}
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
	const when = schedule.date ? describeDate(schedule.date) : '尚未排定，排到日期後在總覽顯示';
	const isNewThread = !discord || !isDiscordId(discord.threadId);
	const canRewrite = config.ai.on && MAX_REWRITES > 0;
	// 每一段用一行「-」隔開（使用者選的樣式）
	const blocks = [
		[`📝 **送審｜第 ${review.version} 版**`, `**${post.name}**`],
		[
			`🗓️ 預定發布：**${when}**`,
			...(post.expiresAt < Infinity ? [`⏳ 最晚發布：${formatTime(post.expiresAt)}`] : []),
			`🖼️ 照片：${photos.length} 張${files.length < photos.length ? `（檔案太大，只附前 ${files.length} 張，其餘請到資料夾查看）` : ''}`,
			...(post.status.evergreen ? ['📚 主題圖卡：這天沒有貼文，由系統自動排入'] : []),
		],
		describeGuessed(post),
		[
			post.useCards ? '⚠️ **請先對照出處，確認內容正確**' : '⚠️ **通過表示照片已取得公開同意**',
			...(discord && discord.keepReject === review.version ? ['⚠️ **這篇已放棄。要恢復，請在這則按 ✅ 通過；不處理就維持放棄**'] : []),
		],
		[
			'**按圖示決定**',
			'✅ 通過',
			'⏭️ 這次不發',
			'❌ 放棄貼文',
			canRewrite ? '🔄 請 AI 換一種寫法' : `🔄 換語氣（${config.ai.on ? 'AI 重寫已關閉，MAX_REWRITES=0' : 'AI 尚未啟用'}）`,
		],
		[
			'**想改文案，直接在這裡留言**',
			...(canRewrite ? [`• 輸入修改意見，AI 會重寫（最多 ${MAX_REWRITES} 次）`] : []),
			'• 輸入「全文：」再貼上完整文案，會直接換掉',
		],
		[
			...(isNewThread ? [] : ['-# 這是最新版，舊的送審訊息已失效']),
			...(discord && discord.lost ? ['-# 原本的送審訊息不見了，這是重新貼出的'] : []),
		],
	];
	// 最後一行的編號用來認出這則訊息，太長時只截前面
	const content = `${blocks.filter((block) => block.length).map((block) => block.join('\n')).join(DIVIDER).slice(0, 1999 - marker.length)}\n${marker}`;
	const caption = copy.get('text.txt').toString('utf8').replace(/^\uFEFF/, '').trim();
	const embeds = [{ title: 'FB 和 IG 文案（兩邊相同）', description: caption.slice(0, 4000) }];
	if (post.status.evergreen) {
		embeds.push({ title: '資料來源', description: post.sourceLines.join('\n') || 'note.txt 未列出出處' });
	}
	if (post.useCards) {
		const description = post.status.cards.items.map(({ title, body }, i) => `圖卡${i + 1}標題：${title}${body ? `\n圖卡${i + 1}內文：${body}` : ''}`).join('\n\n');
		embeds.push({ title: '修改圖卡請照下列格式留言，可一次改多項', description });
	}
	const note = copy.has('note.txt') ? noteForReview(copy.get('note.txt')) : '';
	if (note) {
		const room = post.status.evergreen ? 5950 - embeds.reduce((sum, e) => sum + e.title.length + e.description.length, 0) : 1500;
		if (room > 0) embeds.push({ title: '原始重點（note.txt）', description: note.slice(0, Math.min(room, 1500)) });
	}
	return {
		json: {
			content,
			embeds,
			attachments: files.map(({ name }, id) => ({ id, filename: name })),
			allowed_mentions: { parse: [] },
		},
		files,
	};
}

// Discord 啟用時，每個版本都要有送審訊息；以前手動通過的、或還在一般頻道送審的，也要在論壇重新按 ✅
function needsReviewMessage(post, now) {
	const { review, discord } = post.status;
	if (post.problem || !review || isStarted(post) || isStopped(post) || now > post.expiresAt) {
		return false;
	}
	if (discord && discord.failedVersion === review.version && Math.abs(now - (discord.failedAt || 0)) < DAY) {
		return false; // Discord 拒絕過這個版本，一天後或改了素材才再試，避免每 5 分鐘重送
	}
	return !discord || !isDiscordId(discord.threadId) || discord.version !== review.version || !isDiscordId(discord.messageId);
}

async function sendReview(call, post, now, state, forum) {
	const { status } = post;
	const { review } = status;
	const discord = status.discord || {};
	const copy = isSameAsCopy(post) ? readCopy(post) : null;
	if (!copy || post.isRecovering) {
		return; // 素材被改過，等重新送審；上次開的論壇貼文還沒確認，先不重開
	}
	const marker = `#${status.id}-v${review.version}`;
	let base = carryThread(discord);
	let message = null;
	if (base.threadId && discord.sending && discord.sending.version === review.version) {
		// 上次在論壇貼文裡貼新版時中斷：在最近的訊息裡找，避免重複
		try {
			const recent = await call('GET', `channels/${base.threadId}/messages?limit=100`);
			message = recent.find((item) => item && item.author && item.author.id === state.botId
				&& typeof item.content === 'string' && item.content.split('\n').includes(marker)) || null;
		} catch (error) {
			if (!isThreadGone(error)) {
				throw error;
			}
			base = carryThread(discord, false);
		}
	}
	// 同一則論壇貼文裡的上一版送審訊息；中斷後重來時，它已經移到 old 的最後一則
	const previous = base.threadId ? [discord.messageId, base.old[base.old.length - 1]].find(isDiscordId) || '' : '';
	if (!message) {
		status.discord = { ...base, lost: discord.lost, sending: { version: review.version, at: formatTime(now), time: now } };
		saveStatus(post);
		const payload = buildReview(post, copy, marker);
		try {
			if (base.threadId) {
				message = await call('POST', `channels/${base.threadId}/messages`, payload);
			} else {
				const title = titleOf(post);
				const tagId = forum.tags.get(FORUM_TAGS.pending);
				const thread = await call('POST', `channels/${forum.id}/threads`, {
					json: {
						name: title,
						auto_archive_duration: ARCHIVE_MINUTES,
						...(tagId ? { applied_tags: [tagId] } : {}),
						message: payload.json,
					},
					files: payload.files,
				});
				message = thread.message && isDiscordId(thread.message.id) ? thread.message : { id: thread.id };
				Object.assign(base, { threadId: thread.id, after: message.id, title, ...(tagId ? { tag: FORUM_TAGS.pending } : {}) });
			}
		} catch (error) {
			if (base.threadId && isThreadGone(error)) {
				// 論壇貼文被刪除：下次開新的論壇貼文
				status.discord = { ...carryThread(discord, false), lost: true };
				saveStatus(post);
				return;
			}
			if (error.status === 400 || error.status === 413 || (base.threadId && isLockedOrDenied(error))) {
				const reason = base.threadId && isLockedOrDenied(error) ? '論壇貼文可能被鎖定了，請解除鎖定' : error.message;
				status.discord = { ...base, failedVersion: review.version, failedAt: now, error: reason };
				saveStatus(post);
			}
			throw error;
		}
	}
	status.discord = { ...base, messageId: message.id, version: review.version, seen: [], decision: '' };
	if (!isDiscordId(status.discord.after)) {
		status.discord.after = message.id;
	}
	saveStatus(post);
	for (const emoji of REVIEW_EMOJIS) {
		await addReaction(call, status.discord.threadId, message.id, emoji);
	}
	if (previous) {
		await removeOwnReactions(call, status.discord.threadId, previous);
	}
}

// 依狀態決定論壇貼文的標籤，每篇只掛一個
function desiredTag(post, now, isDone) {
	if (isDone || isFinished(post)) {
		return FORUM_TAGS.published;
	}
	const { review, discord } = post.status;
	const isCurrent = Boolean(discord) && Boolean(review) && discord.version === review.version;
	const { label } = classify(post, now);
	if (post.isSettling) {
		return FORUM_TAGS.pending;
	}
	if (post.problem || /需人工確認|部分發布|發布失敗|素材有問題/.test(label)
		|| (isCurrent && ['conflict', 'hold', 'code'].includes(discord.decision))
		|| (discord && review && discord.failedVersion === review.version)) {
		return FORUM_TAGS.attention;
	}
	if ((post.status.evergreen && post.status.evergreen.released) || label === '已過期' || label === '已放棄' || (isCurrent && ['skip', 'reject'].includes(discord.decision))) {
		return FORUM_TAGS.skipped;
	}
	return isApproved(post) ? FORUM_TAGS.approved : FORUM_TAGS.pending;
}

// 更新論壇貼文的標籤和標題；已發布的換成「已發佈」並封存。改標題 10 分鐘只能 2 次，被擋時只延後這一篇
async function updateThreads(call, posts, donePosts, now, forum, errors) {
	const targets = [
		...posts.filter((post) => !(post.problem && !post.duplicateOf)).map((post) => ({ post, isDone: false })),
		...donePosts.map((post) => ({ post, isDone: true })),
	].filter(({ post }) => threadOf(post) && !post.status.discord.closed);
	let count = 0;
	for (const { post, isDone } of targets) {
		const { discord } = post.status;
		const tag = desiredTag(post, now, isDone);
		const tagId = forum.tags.get(tag);
		const title = isDone ? '' : titleOf(post);
		const isTagWaiting = Number(discord.tagRetryAt) > now;
		const needsTitle = Boolean(title) && title !== discord.title && !(Number(discord.titleRetryAt) > now);
		const needsTag = Boolean(tagId) && tag !== discord.tag && !isTagWaiting;
		// 已發布的要等改標籤的等待時間過了，再一起改標籤和封存，避免先封存而漏掉標籤
		if ((!needsTitle && !needsTag && !isDone) || (isDone && isTagWaiting)) {
			continue;
		}
		if (count >= MAX_THREAD_UPDATES) {
			break;
		}
		count += 1;
		const before = JSON.stringify(discord);
		const at = `channels/${discord.threadId}`;
		try {
			if (needsTitle) {
				try {
					await call('PATCH', at, { json: { name: title, archived: false }, soft: true });
					discord.title = title;
					delete discord.titleRetryAt;
				} catch (error) {
					if (!error.softLimited) {
						throw error;
					}
					discord.titleRetryAt = Date.now() + error.retryAfter * 1000;
				}
			}
			if (needsTag || isDone) {
				try {
					await call('PATCH', at, { json: { ...(needsTag ? { applied_tags: [tagId] } : {}), archived: isDone }, soft: true });
					if (needsTag) {
						discord.tag = tag;
						delete discord.tagRetryAt;
					}
					if (isDone) {
						discord.closed = true;
					}
				} catch (error) {
					if (!error.softLimited) {
						throw error;
					}
					discord.tagRetryAt = Date.now() + error.retryAfter * 1000;
				}
			}
		} catch (error) {
			if (isFatal(error)) {
				throw error;
			}
			if (isDone) {
				// 已發布的：被刪除或鎖定就不再處理，暫時的錯誤最多試 3 次
				discord.closeTries = (Number(discord.closeTries) || 0) + 1;
				if (isThreadGone(error) || isLockedOrDenied(error) || discord.closeTries >= 3) {
					discord.closed = true;
				}
			} else if (!isThreadGone(error)) {
				errors.push(`「${post.name}」的論壇貼文無法更新（${error.message}）`);
			}
		} finally {
			if (JSON.stringify(discord) !== before) {
				saveStatus(post);
			}
		}
	}
}

// 依序送出通知和回覆、送審訊息、補上缺少的圖示、更新標籤和標題；單一則失敗不擋其他的，整個 Discord 不能用時才停
async function sendAll(call, config, posts, donePosts, now, state, fix, forum) {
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
				content: `${item.mention ? `<@${config.discord.user}> ` : ''}${layoutText(item.text)}`.slice(0, 2000),
				allowed_mentions: { users: item.mention ? [config.discord.user] : [] },
			};
			if (item.replyTo) {
				json.message_reference = { message_id: item.replyTo, fail_if_not_exists: false };
			}
			try {
				await call('POST', `channels/${isDiscordId(item.thread) ? item.thread : config.discord.channel}/messages`, { json });
			} catch (error) {
				// 論壇貼文被刪除或鎖定：改貼到提醒頻道，並註明是哪一篇
				if (isDiscordId(item.thread) && (isThreadGone(error) || isLockedOrDenied(error))) {
					const text = item.name && !item.text.includes(`「${item.name}」`) ? `「${item.name}」${item.text}` : item.text;
					retry.push({ ...item, text, thread: '', replyTo: '' });
					continue;
				}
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
	for (const post of posts.filter((item) => needsReviewMessage(item, now) && !item.isRecovering && isSameAsCopy(item)).slice(0, MAX_REVIEW_SENDS)) {
		await attempt(() => sendReview(call, post, now, state, forum));
	}
	for (const { channel, id, missing } of fix.slice(0, MAX_REVIEW_SENDS)) {
		await attempt(async () => {
			for (const emoji of missing) {
				await addReaction(call, channel, id, emoji);
			}
		});
	}
	await attempt(() => updateThreads(call, posts, donePosts, now, forum, errors));
	state.sendError = errors[0] || '';
	state.warning = describeMissingTags(forum);
}

// 讀取順序：已放棄的排最後，其他依預定日期（沒有日期的在後）；同一類中上次讀完的時間早的先讀
function sortForReading(posts, state) {
	const keyOf = (post) => {
		const { schedule } = post.status;
		const date = schedule && schedule.date ? schedule.date : '9999-99-99';
		return `${isAbandoned(post) ? 1 : 0}${date}`;
	};
	const lastOf = (post) => state.lastRead[threadOf(post)] || 0;
	return [...posts].sort((a, b) => (keyOf(a) === keyOf(b) ? lastOf(a) - lastOf(b) : keyOf(a) < keyOf(b) ? -1 : 1));
}

// mode：read 只讀取並處理圖示和訊息（發布前用）；full 另外貼出送審訊息、通知和回覆，並更新標籤和標題
// ok：讀取時沒有整個 Discord 都不能用的錯誤；unread：新訊息沒讀完的論壇貼文（可能漏掉換文案），這幾篇不發布
// 圖示另外在發布前逐篇確認
async function syncDiscord(config, now, mode) {
	if (config.discord.state === 'off') {
		return { ok: true, notes: [], unread: new Set() };
	}
	if (config.discord.state === 'invalid') {
		return { ok: false, notes: [describeDiscordProblem()], unread: new Set() };
	}
	let state;
	try {
		state = readDiscordState();
	} catch (error) {
		return { ok: false, notes: [error.message], unread: new Set() }; // 不覆寫損壞的檔案
	}
	const notes = [];
	const call = makeDiscordClient(config, state, mode === 'read' ? 60 * 1000 : 180 * 1000);
	let ok = false;
	let unreadReactions = new Set(); // 圖示這次沒讀到的論壇貼文
	let skippedTag;
	let unread = new Set();
	try {
		state.botId = String((await call('GET', 'users/@me')).id || '');
		if (state.botId === config.discord.user) {
			throw new Error('.env 的 DISCORD_USER_ID 填成 Bot 自己的 ID，請改成你自己的使用者 ID');
		}
		const forum = await readForum(call, config);
		skippedTag = forum.tags.get(FORUM_TAGS.skipped);
		await readNoticeChannel(call, config);
		const posts = listPosts(ROOT);
		const donePosts = listPosts(DONE_DIR);
		markDuplicates(posts, donePosts);
		posts.forEach((post) => inspect(post, now));
		if (mode === 'full') {
			await recoverThreads(call, posts, forum, state);
		}
		const context = { config, now, state, answers: 0, guildId: forum.guildId };
		await readNoticeMessages(call, config, context);
		// 篇數多時次數可能不夠：快要發布的先讀，已放棄的最後；同一類中久沒讀的先讀
		const order = sortForReading(posts, state);
		unread = await readThreads(call, order, context, notes);
		const known = new Set(posts.map(threadOf).filter(Boolean));
		state.lastRead = Object.fromEntries(Object.entries(state.lastRead).filter(([id]) => known.has(id)));
		const fix = [];
		const reviewing = order.filter((item) => isReviewing(item, now));
		unreadReactions = new Set(reviewing.map(threadOf));
		for (const post of reviewing) {
			try {
				await readReactions(call, config, post, now, state, fix);
				unreadReactions.delete(threadOf(post));
			} catch (error) {
				// 次數用完：剩下的維持原本的決定，發布前還會逐篇再確認
				if (error.exhausted) {
					notes.push('呼叫 Discord 的次數不夠，有幾篇的圖示這次沒讀，下次接著讀');
					break;
				}
				// 單一篇讀不到不擋其他篇；這篇維持原本的決定，發布前還會再確認
				if (isFatal(error)) {
					throw error;
				}
				notes.push(`「${post.name}」的圖示讀取失敗：${error.message}`);
			}
		}
		state.readError = '';
		ok = true;
		if (mode === 'full') {
			try {
				// 留言還沒讀完的先不重寫：建立新版後，沒讀到的留言會被當成對舊版的回應
				await runAiRequests(posts.filter((post) => !unread.has(threadOf(post))), now, state);
			} catch (error) {
				notes.push(`AI 重寫時發生錯誤：${error.message}`);
			}
			try {
				await sendAll(call, config, posts, donePosts, now, state, fix, forum);
			} catch (error) {
				state.sendError = error.message;
			}
			if (state.sendError) {
				notes.push(`Discord 送出失敗：${state.sendError}`);
			}
			if (state.warning) {
				notes.push(state.warning);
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
	return { ok, notes, unread, unreadReactions, call, skippedTag };
}

// 發布前最後確認：只讀不寫。這一篇仍是本人 ✅ 的同一版，而且上傳期間使用者沒有在這則論壇貼文輸入新訊息才發布
// 上傳期間有新訊息時這次先不發，交給下次讀取處理（可能是換文案或撤回）
async function confirmApproval(config, post, now) {
	if (config.discord.state === 'off') {
		return true;
	}
	const { review, discord } = post.status;
	if (config.discord.state !== 'on' || !discord || !isDiscordId(discord.threadId) || !isDiscordId(discord.messageId)
		|| discord.version !== review.version || discord.hold || hasPendingRewrite(post)) {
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
		const after = isDiscordId(discord.after) ? discord.after : discord.messageId;
		const isQuiet = async () => {
			const recent = await call('GET', `channels/${discord.threadId}/messages?after=${after}&limit=100`);
			return Array.isArray(recent) && recent.length < 100
				&& !recent.some((message) => message && message.author && message.author.id === config.discord.user);
		};
		// 讀圖示前後各確認一次沒有新訊息，讀圖示期間換文案也不會發出舊版
		if (await isQuiet()) {
			const { chosen } = await readChosen(call, config, discord.threadId, discord.messageId);
			// 有 🔄 表示要換寫法（可能是上傳期間才按的），這次不發
			isConfirmed = chosen.has(EMOJIS.approve) && !chosen.has(EMOJIS.skip) && !chosen.has(EMOJIS.reject) && !chosen.has(EMOJIS.redo)
				&& await isQuiet();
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

// 試跑時手動執行：只測試連線和權限，不送審，也不在論壇開貼文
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
		const forum = await readForum(call, config);
		const info = await readNoticeChannel(call, config);
		const message = await call('POST', `channels/${channel}/messages`, {
			json: {
				content: `<@${config.discord.user}> 🔧 試跑：Discord 連線測試成功（Bot「${me.username}」、提醒頻道「#${info.name}」、審核論壇「${forum.name}」）。試跑模式不會送審或發文，這則訊息可以刪除。`,
				allowed_mentions: { users: [config.discord.user] },
			},
		});
		await addReaction(call, channel, message.id, EMOJIS.approve);
		const missing = describeMissingTags(forum);
		return [`Discord 連線測試成功：已在「#${info.name}」貼出測試訊息，讀得到論壇「${forum.name}」`, ...(missing ? [missing] : [])];
	} catch (error) {
		return [`Discord 連線測試失敗：${error.message}`];
	}
}
