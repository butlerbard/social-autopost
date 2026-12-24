// ---------- 主題圖卡：自動排入（補位）、取消和放回題材庫 ----------
function canFill() {
	return !config.dryRun && config.ai.on && config.discord.state === 'on' && config.evergreen.lead > 0;
}

function liveSlot(post, now) {
	const { slot } = post.status.evergreen;
	return isSlot(slot) && now < toTime(slotEnd(slot));
}

function fillTaken(post, all) {
	const { slot } = post.status.evergreen;
	return all.some(({ status }) => status !== post.status && (!post.status.id || status.id !== post.status.id)
		&& (status.schedule ? status.schedule.week : status.week) === slot);
}

// 補位在等圖卡或轉檔時也保留原位。到了發布時間素材仍有問題才讓出。
function planFill(post, all, now) {
	const { evergreen, schedule } = post.status;
	const { slot } = evergreen;
	const date = schedule && schedule.week === slot && schedule.date < slotEnd(slot) ? schedule.date : slot;
	const broken = post.materialProblem && !post.isSettling && now >= toTime(date, config.minutes);
	if (schedule && schedule.skip === slot && !evergreen.released) evergreen.released = 'skip';
	const keep = !broken && liveSlot(post, now) && !evergreen.released && !isAbandoned(post)
		&& now <= post.expiresAt && !fillTaken(post, all);
	post.status.schedule = { tag: '', kind: 'weekly', date: keep ? date : '', week: keep ? slot : '' };
}

function fillDecision(post, decision, now) {
	const { evergreen, schedule, review } = post.status;
	if (decision === 'skip' || decision === 'reject') {
		evergreen.released = decision;
		Object.assign(schedule, { date: '', week: '' });
		const undo = decision === 'skip' ? '取消 ⏭️ 再按 ✅' : '取消 ❌';
		const end = slotEnd(evergreen.slot); // 這天起就過期
		return `已取消 ${describeDate(evergreen.slot)} 的發文，這篇不會改排其他日期。想恢復，請在 ${describeDay(addDays(end, -1))} 以前${undo}；這天若已排入其他貼文就無法恢復。沒有恢復的話，${describeDay(end)} 會放回題材庫（${EVERGREEN_NAME}）。`;
	}
	if (decision !== 'approve' && !(decision === '' && evergreen.released)) return '';
	if (!liveSlot(post, now) || fillTaken(post, [...listPosts(ROOT), ...listPosts(DONE_DIR)])) {
		evergreen.released = 'taken';
		review.approved = null;
		Object.assign(schedule, { date: '', week: '' });
		return liveSlot(post, now) ? '這天已排入其他貼文，無法恢復這篇主題圖卡。' : '原本的發文日已過期或不存在，無法恢復這篇主題圖卡。';
	} else if (!decision && evergreen.released === 'skip') {
		return '已取消 ⏭️，還要按 ✅ 才會恢復原本的發文日。';
	} else if (evergreen.released && (decision || evergreen.released === 'reject')) {
		delete evergreen.released;
		Object.assign(schedule, { date: evergreen.slot, week: evergreen.slot });
		return decision ? approvedText(post, now) : `已恢復 ${describeDate(evergreen.slot)} 的發文，按 ✅ 才會發布。`;
	}
	return '';
}

function freeTopicDir(root, name) {
	// status.json 可能經過手動修改，只接受單一資料夾名稱。
	if (!name || /[\\/]/.test(name) || /^[._]/.test(name) || name === '已發布') throw new Error('題材名稱不正確');
	let dir = path.join(root, name);
	for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, `${name} (${n})`);
	return dir;
}

// 只清程式的檔案，最後才刪掉歸還紀錄。中斷後從資料夾內容就能接著清。
async function cleanTopic(dir, discord, notes) {
	const file = path.join(dir, 'status.json');
	// 沒有補位紀錄的題材一律不動，裡面的檔案都是使用者的
	const status = fs.existsSync(file) ? readJson(file, {}) : {};
	if (!status || !status.evergreen) return;
	if (!status.returning) {
		// 標了補位但沒有移出去：還沒產生過其他檔案，只拿掉標記
		fs.unlinkSync(file);
		return;
	}
	const { slot, topic } = status.evergreen;
	const thread = threadOf({ status });
	if (thread && status.discord.tag !== FORUM_TAGS.skipped) {
		try {
			if (!discord.skippedTag) throw new Error('論壇缺少「不發佈」標籤');
			await discord.call('PATCH', `channels/${thread}`, { json: { applied_tags: [discord.skippedTag] }, soft: true });
		} catch (error) {
			notes.push(`「${topic}」未能改成「不發佈」：${error.message}`);
		}
	}
	notify([{ key: `return:${status.id}`, text: `主題圖卡「${topic}」沒有在 ${describeDate(slot)} 發布，題材已放回題材庫（_主題圖卡）。` }]);
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const name = entry.name;
		const target = path.join(dir, name);
		if (entry.isDirectory() && /^送審副本-v\d+$/.test(name)) {
			for (const child of fs.readdirSync(target, { withFileTypes: true })) {
				if (child.isFile() && /^(?:text\.txt|note\.txt|\d{2}\.jpg)$/.test(child.name)) fs.unlinkSync(path.join(target, child.name));
			}
			if (!fs.readdirSync(target).length) fs.rmdirSync(target);
		} else if (entry.isFile() && (DRAFT_NAME.test(name) || CARD_FILE.test(name) || ['published.txt', 'status.json.tmp'].includes(name))) {
			fs.unlinkSync(target);
		}
	}
	fs.unlinkSync(file);
}

function fillState() {
	const raw = fs.existsSync(EVERGREEN_FILE) ? readJson(EVERGREEN_FILE, null) : {};
	const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
	const fill = raw && raw.fill;
	const strings = (items) => Array.isArray(items) && items.every((item) => typeof item === 'string');
	if (!record(raw) || (raw.used !== undefined && !strings(raw.used)) || (raw.titles !== undefined && !strings(raw.titles))
		|| (raw.theme !== undefined && typeof raw.theme !== 'string') || (raw.cursors !== undefined && !record(raw.cursors))
		|| (raw.nextSearchAt !== undefined && !Number.isFinite(raw.nextSearchAt)) || (raw.failures !== undefined && !Number.isInteger(raw.failures))
		|| (fill !== undefined && (!record(fill) || !Array.isArray(fill.dates) || !fill.dates.every(isDate)
			|| typeof fill.theme !== 'string' || !record(fill.times) || !Object.values(fill.times).every(Number.isFinite)
			|| (fill.pending !== undefined && typeof fill.pending !== 'string')))) {
		throw new Error('.evergreen.json 內容異常，暫停自動排入主題圖卡');
	}
	return { ...readEvergreenState(raw), fill: fill || { dates: [], theme: '', times: {} } };
}

function announceFill(post) {
	const { slot } = post.status.evergreen;
	notify([{ key: `fill:${slot}`, text: `📚 ${describeDate(slot)} 還沒有貼文，已自動排入主題圖卡「${post.name}」。按 ✅ 才會發布，不想發請按 ❌。` }]);
}

async function manageFills(now, discord, notes) {
	const posts = listPosts(ROOT);
	const done = listPosts(DONE_DIR);
	markDuplicates(posts, done);
	const returned = new Set();
	for (const post of posts) {
		if (!post.status.evergreen || post.problem || liveSlot(post, now) || discord.unread.has(threadOf(post)) || discord.unreadReactions.has(threadOf(post))) continue;
		const latest = loadPost(post.name, post.dir);
		const { status } = latest;
		if (latest.problem || status.id !== post.status.id || !status.evergreen || liveSlot(latest, now)
			|| isStarted(latest) || isStopped(latest)) continue; // failed 是確定沒發出，一樣歸還
		fs.mkdirSync(EVERGREEN_DIR, { recursive: true });
		const dir = freeTopicDir(EVERGREEN_DIR, status.evergreen.topic);
		status.returning = true;
		saveStatus(latest);
		fs.renameSync(latest.dir, dir);
		returned.add(post);
		await cleanTopic(dir, discord, notes);
	}

	const active = posts.filter((post) => !returned.has(post));
	if (project) await fillSlots(active, done, now, discord, notes);
}

async function fillSlots(active, done, now, discord, notes) {
	const state = fillState();
	const { fill } = state;
	// pending 對應唯一一次移動。已在 materials 就只補通知，仍在庫存才接著改名。
	const moved = active.find((post) => fill.pending && post.status.id === fill.pending && post.status.evergreen);
	if (moved) {
		announceFill(moved);
		delete fill.pending;
		saveEvergreenState(state);
	}
	const topics = [];
	const fonts = hasCardFonts();
	for (const name of storedTopics()) {
		const dir = path.join(EVERGREEN_DIR, name);
		const file = path.join(dir, 'status.json');
		const status = fs.existsSync(file) ? readJson(file, {}) : {};
		const pending = fill.pending && status.id === fill.pending && !status.returning && status.evergreen
			&& liveSlot({ status }, now) && now < toTime(status.evergreen.slot, config.minutes);
		if (!pending) await cleanTopic(dir, discord, notes);
		if (!canFill() || name.startsWith('_')) continue;
		const post = tryLoadPost(name, dir);
		if (post.problem || post.materialProblem) continue;
		if (!post.cardTheme) post.cardTheme = topicTheme(readText(path.join(dir, 'note.txt')));
		// 使用者自己放的題材可能沒寫「# 圖卡主題：」；缺主題或重點的寫不出文案，不選
		if (!post.cardTheme) post.cardTheme = '主題圖卡';
		if (!post.note || !post.note.topic || !post.note.points) continue;
		topics.push({ post, pending, theme: post.cardTheme, time: fill.times[name] || 0 });
	}
	if (!canFill() || !topics.length) return;

	// 使用者的貼文在等 AI 寫文案，或檔案剛放好：這次還排不進空檔，先替它們留著，不用題材補
	const drafting = new Set(active.filter((post) => post.needsAi && post.photos.length && !post.materialProblem));
	active.forEach((post) => inspect(post, now));
	const missing = plan(active, done, now, config);
	const waiting = active.filter((post) => (drafting.has(post) || post.isSettling) && !post.problem && !post.status.evergreen
		&& post.tag.kind === 'weekly' && !isStarted(post) && !isStopped(post) && !isAbandoned(post));
	// 上次中斷的先接續，避免 pending 被另一天的補位蓋掉
	const isRetry = (slot) => topics.some((item) => item.pending && item.post.status.evergreen.slot === slot);
	missing.sort((a, b) => Number(isRetry(b)) - Number(isRetry(a)) || (a < b ? -1 : 1));
	const end = addDays(toDate(now), config.evergreen.lead);
	for (const slot of missing) {
		if (slot > end || now >= toTime(slot, config.minutes)
			|| [...active, ...done].some((post) => post.tag.kind === 'fixed' && post.tag.date === slot)) continue;
		const retry = topics.find((item) => item.pending && item.post.status.evergreen.slot === slot);
		const owner = retry ? -1 : waiting.findIndex((post) => post.expiresAt >= toTime(slot, config.minutes)
			&& !(post.status.schedule && post.status.schedule.skip && slot <= post.status.schedule.skip));
		if (owner >= 0) {
			waiting.splice(owner, 1);
			continue;
		}
		if (!retry && fill.dates.includes(slot)) continue;
		const choices = topics.filter((item) => !item.pending && item.post.expiresAt >= toTime(slot, config.minutes));
		choices.sort((a, b) => Number(a.theme === fill.theme) - Number(b.theme === fill.theme)
			|| a.time - b.time || a.post.name.localeCompare(b.post.name, 'zh-Hant', { numeric: true }));
		const chosen = retry || choices.find(({ post }) => fonts || post.photos.length);
		if (!chosen || (!fonts && !chosen.post.photos.length)) {
			if (retry || choices.length) notify([{ key: 'card-fonts', text: CARD_FONT_NOTICE }]);
			continue;
		}
		const { post, theme } = chosen;
		const topic = post.name;
		const target = freeTopicDir(ROOT, topic);
		// 先在原處標明身分，再記錄這次補位。改名是唯一讓一般排程看到題材的步驟。
		if (!retry) {
			post.status.id = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
			post.status.evergreen = { slot, theme, topic };
			saveStatus(post);
			fill.pending = post.status.id;
			fill.dates.push(slot);
			fill.theme = theme;
			fill.times = { ...fill.times, [topic]: now };
		}
		saveEvergreenState(state);
		const marked = readJson(path.join(post.dir, 'status.json'), {});
		if (!marked.evergreen || marked.evergreen.slot !== slot || marked.id !== fill.pending) {
			throw new Error(`「${topic}」的排入紀錄已變動，未移出題材`);
		}
		fs.renameSync(post.dir, target);
		announceFill({ name: path.basename(target), status: post.status });
		delete fill.pending;
		saveEvergreenState(state);
		topics.splice(topics.indexOf(chosen), 1);
	}
}
