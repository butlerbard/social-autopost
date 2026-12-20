// 檢查素材 → 安排日期並建立送審副本 → 發布已通過且到期的貼文 → 產生總覽資料
// 沒有通過審核的內容一律不發布；發布時只使用通過審核的副本。
// 狀態存在各貼文資料夾的 status.json；寫入順序的重點是「寧可停下來問人，也不重複發文」。
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = '/files/materials';
const DONE_DIR = path.join(ROOT, '已發布');
const LOCK_FILE = path.join(ROOT, '.lock');
const CACHE_FILE = path.join(ROOT, '.overview-cache.json');
const OVERVIEW_FILE = path.join(ROOT, '總覽.xlsx');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const TAIPEI_OFFSET = 8 * 60 * MINUTE;
const STABLE_TIME = 5 * MINUTE;
const CHECK_INTERVAL = 60 * MINUTE; // 和流程的「每小時檢查」一致
const LOCK_EXPIRE = 20 * MINUTE;
const MAX_ATTEMPTS = 5;
const MAX_PHOTOS = 10;
const MAX_PHOTO_SIZE = 8 * 1024 * 1024;
const MAX_CAPTION = 2200;
const MAX_HASHTAGS = 30;
const BATCH_DAY = 20; // 每月 20 日起安排下個月的貼文
const COPY_PREFIX = '送審副本-v';

// ---------- 設定 ----------
function readConfig() {
	const weekday = Number($env.PUBLISH_WEEKDAY || 1);
	const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec($env.PUBLISH_TIME || '12:30');
	if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
		throw new Error('.env 的 PUBLISH_WEEKDAY 必須是 1（週一）到 7（週日）');
	}
	if (!time) {
		throw new Error('.env 的 PUBLISH_TIME 格式必須是 HH:MM，例如 12:30');
	}
	const config = {
		dryRun: String($env.DRY_RUN || 'true').trim().toLowerCase() !== 'false',
		weekday,
		minutes: Number(time[1]) * 60 + Number(time[2]),
		version: $env.GRAPH_VERSION || 'v26.0',
		pageId: $env.FB_PAGE_ID || '',
		igId: $env.IG_USER_ID || '',
		token: $env.META_PAGE_TOKEN || '',
	};
	if (!config.dryRun && !(config.pageId && config.igId && config.token)) {
		throw new Error('正式發布需要在 .env 填寫 FB_PAGE_ID、IG_USER_ID、META_PAGE_TOKEN');
	}
	return config;
}

// ---------- 時間（一律以台灣時間計算，日期格式 YYYY-MM-DD，一週從週一開始） ----------
function formatTime(time) {
	return new Date(time + TAIPEI_OFFSET).toISOString().slice(0, 16).replace('T', ' ');
}

function toDate(time) {
	return formatTime(time).slice(0, 10);
}

function toTime(date, minutes = 0) {
	return Date.parse(`${date}T00:00:00Z`) - TAIPEI_OFFSET + minutes * MINUTE;
}

function isDate(value) {
	return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(toTime(value)) && toDate(toTime(value)) === value;
}

function addDays(date, days) {
	return toDate(toTime(date) + days * DAY);
}

function mondayOf(date) {
	const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
	return addDays(date, -((weekday + 6) % 7));
}

// ---------- 檔案 ----------
function readText(file) {
	return fs.readFileSync(file).toString('utf8').replace(/^\uFEFF/, '');
}

function writeFileSafely(file, content) {
	// 強制寫入硬碟後才換名，避免斷電時遺失「發布中」紀錄
	const handle = fs.openSync(`${file}.tmp`, 'w');
	try {
		fs.writeFileSync(handle, content, 'utf8');
		fs.fsyncSync(handle);
	} finally {
		fs.closeSync(handle);
	}
	fs.renameSync(`${file}.tmp`, file);
}

function saveStatus(post) {
	if (config.dryRun) {
		return;
	}
	writeFileSafely(path.join(post.dir, 'status.json'), JSON.stringify(post.status, null, '\t'));
}

function readPhoto(file) {
	const content = fs.readFileSync(file);
	const isJpeg = content.length > 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff;
	return { content, isJpeg };
}

function isValidSchedule({ kind, date, week }) {
	if (![date, week].every((value) => value === '' || isDate(value))) {
		return false;
	}
	if (kind === 'weekly') {
		return date === '' ? week === '' : week === mondayOf(date);
	}
	return week === '' && (kind === 'rush' || date !== '');
}

function isValidStatus(status) {
	const states = ['pending', 'publishing', 'done', 'failed'];
	if (!status || typeof status !== 'object' || ![status.fb, status.ig].every((item) => item && states.includes(item.state))) {
		return false;
	}
	const { id, schedule, review, attempts } = status;
	if (attempts !== undefined && !(Number.isInteger(attempts) && attempts >= 0)) {
		return false;
	}
	if (schedule === undefined && review === undefined) {
		return true; // 第一階段的舊格式：沒有通過紀錄，會重新送審
	}
	return Boolean(id) && typeof id === 'string'
		&& Boolean(schedule) && ['weekly', 'rush', 'fixed'].includes(schedule.kind)
		&& isValidSchedule(schedule)
		&& Boolean(review) && Number.isInteger(review.version) && review.version > 0;
}

function newPost(name, dir) {
	return {
		name,
		dir,
		status: { fb: { state: 'pending' }, ig: { state: 'pending' } },
		caption: '',
		photos: [],
		unsupported: [],
		hasNote: false,
		expiresAt: Infinity,
		unchanged: false, // 目前的素材是否和送審副本相同
		isSettling: false, // 檔案剛更新，稍後再看
		problem: '', // 需要人工確認
		materialProblem: '', // 修正素材即可
	};
}

// 資料夾名稱的標記：[插隊] 或 [指定 2027-01-05]
function readTag(name) {
	const tags = [...name.matchAll(/[[［【]\s*(插隊|指定)([^\]］】]*)[\]］】]/g)];
	// 只有一邊括號的也算標記，避免寫錯時被當成每週的貼文
	const starts = name.match(/[[［【]\s*(插隊|指定)|(?<![[［【]\s*)(插隊|指定\s*[\d-]+)\s*[\]］】]/g) || [];
	if (!starts.length) {
		return { tag: '', kind: 'weekly', date: '' };
	}
	const isSingle = starts.length === 1 && tags.length === 1;
	const [, word, rest] = tags[0] || ['', '', ''];
	const value = rest.trim();
	if (isSingle && word === '插隊' && !value) {
		return { tag: '插隊', kind: 'rush', date: '' };
	}
	if (isSingle && word === '指定' && isDate(value)) {
		return { tag: `指定 ${value}`, kind: 'fixed', date: value };
	}
	return { tag: '', kind: 'weekly', date: '', problem: '資料夾名稱的標記有誤，請寫成 [插隊] 或 [指定 2027-01-05]，只能選一個' };
}

// 從 note.txt 讀取類型和最晚發布時間，其他欄位由寫文案的步驟使用
function readNote(text) {
	if (text.includes('\uFFFD')) {
		return { problem: 'note.txt 不是 UTF-8 編碼，請用記事本另存成 UTF-8' };
	}
	const lines = text.split(/\r?\n/).filter((line) => !line.trim().startsWith('#'));
	const valuesOf = (label) => lines
		.map((line) => new RegExp(`^\\s*${label}\\s*(?:（[^）]*）|\\([^)]*\\))?\\s*[：:](.*)$`).exec(line))
		.filter(Boolean)
		.map((match) => match[1].trim())
		.filter(Boolean);
	if (lines.some((line) => /^\s*(類型|最晚發布時間)\s*(（[^）]*）|\([^)]*\))?(\s*\d|\s+[^\s：:（(]|\s*$)/.test(line))) {
		return { problem: 'note.txt 的「類型」或「最晚發布時間」後面要加冒號' };
	}
	const limits = valuesOf('最晚發布時間');
	if (!limits.length) {
		return valuesOf('類型').some((value) => value.includes('宣傳'))
			? { problem: 'note.txt 的類型是宣傳，必須填寫「最晚發布時間」' }
			: {};
	}
	const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+([01]?\d|2[0-3])[:：]([0-5]\d)$/.exec(limits[0]);
	const date = match ? [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-') : '';
	if (limits.length > 1 || !isDate(date)) {
		return { problem: 'note.txt 的「最晚發布時間」無法辨識，請只填一個，例如 2027-01-14 18:00' };
	}
	return { expiresAt: toTime(date, Number(match[4]) * 60 + Number(match[5])) };
}

function loadPost(name, dir) {
	const post = newPost(name, dir);
	const files = fs.readdirSync(dir);

	if (files.includes('status.json')) {
		let status = null;
		try {
			status = JSON.parse(readText(path.join(dir, 'status.json')));
		} catch (error) {
			// 無法解析時視為內容異常，由下方統一處理
		}
		if (isValidStatus(status)) {
			post.status = status;
		} else {
			post.problem = 'status.json 內容異常，請先確認是否已發布';
		}
	}

	// 已發出其中一個平台後，總覽顯示當時的文案
	const captionFile = isStarted(post) && files.includes('published.txt') ? 'published.txt' : 'text.txt';
	if (files.includes(captionFile)) {
		post.caption = readText(path.join(dir, captionFile)).trim();
	}
	post.photos = files
		.filter((file) => /\.jpe?g$/i.test(file) && !file.startsWith('.'))
		.sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
	post.unsupported = files.filter((file) => /\.(png|heic|heif|webp|gif|bmp|tiff?|mp4|mov)$/i.test(file));

	post.tag = readTag(name);
	post.hasNote = files.includes('note.txt');
	const note = post.hasNote ? readNote(readText(path.join(dir, 'note.txt'))) : {};
	post.expiresAt = note.expiresAt || Infinity;
	post.materialProblem = post.tag.problem || note.problem || '';
	return post;
}

// 單一資料夾讀取失敗時只停下該篇，不影響其他貼文
function tryLoadPost(name, dir) {
	try {
		return loadPost(name, dir);
	} catch (error) {
		return { ...newPost(name, dir), tag: readTag(name), problem: `資料夾無法讀取：${error.message}` };
	}
}

function listPosts(root) {
	if (!fs.existsSync(root)) {
		return [];
	}
	return fs.readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== '已發布' && !/^[._]/.test(entry.name))
		.map((entry) => tryLoadPost(entry.name, path.join(root, entry.name)))
		.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }));
}

function findProblem(post) {
	if (post.materialProblem) {
		return post.materialProblem;
	}
	if (!post.caption) {
		return '缺少 text.txt 或內容是空的';
	}
	if (post.caption.includes('\uFFFD')) {
		return 'text.txt 不是 UTF-8 編碼，請用記事本另存成 UTF-8';
	}
	if (post.caption.length > MAX_CAPTION) {
		return `文案 ${post.caption.length} 字元，超過 IG 上限 ${MAX_CAPTION}`;
	}
	if ((post.caption.match(/[#＃][^\s#＃]+/g) || []).length > MAX_HASHTAGS) {
		return `hashtag 超過 ${MAX_HASHTAGS} 個`;
	}
	if (post.unsupported.length) {
		return `不支援的檔案：${post.unsupported.join('、')}，照片請轉成 JPG`;
	}
	if (!post.photos.length) {
		return '沒有 JPG 照片';
	}
	if (post.photos.length > MAX_PHOTOS) {
		return `照片 ${post.photos.length} 張，超過上限 ${MAX_PHOTOS} 張`;
	}
	for (const photo of post.photos) {
		const file = path.join(post.dir, photo);
		if (fs.statSync(file).size > MAX_PHOTO_SIZE) {
			return `${photo} 超過 8MB，請先縮小`;
		}
		if (!readPhoto(file).isJpeg) {
			return `${photo} 不是真正的 JPG，請重新轉檔`;
		}
	}
	if (post.tag.kind === 'fixed' && post.expiresAt < toTime(post.tag.date, config.minutes)) {
		return '最晚發布時間早於指定日期的發布時間，請調整其中一個';
	}
	return '';
}

// ---------- 送審副本 ----------
function sourceFiles(post) {
	return ['text.txt', ...(post.hasNote ? ['note.txt'] : []), ...post.photos];
}

function copyDirOf(post) {
	return path.join(post.dir, `${COPY_PREFIX}${post.status.review.version}`);
}

// 副本資料夾只有一層檔案。不用 fs.rmSync，因為 Windows 版 Node 24 遇到中文路徑會當掉
function removeCopy(dir) {
	if (!fs.existsSync(dir)) {
		return;
	}
	for (const name of fs.readdirSync(dir)) {
		fs.unlinkSync(path.join(dir, name));
	}
	fs.rmdirSync(dir);
}

function isSameAsCopy(post) {
	if (!post.status.review || !fs.existsSync(copyDirOf(post))) {
		return false;
	}
	const names = sourceFiles(post);
	if ([...names].sort().join('\n') !== fs.readdirSync(copyDirOf(post)).sort().join('\n')) {
		return false;
	}
	return names.every((name) => {
		const source = fs.readFileSync(path.join(post.dir, name));
		return source.equals(fs.readFileSync(path.join(copyDirOf(post), name)));
	});
}

function isSettling(post, now) {
	const targets = [post.dir, ...sourceFiles(post).map((file) => path.join(post.dir, file))];
	return targets.some((target) => Math.abs(now - fs.statSync(target).mtimeMs) < STABLE_TIME);
}

function inspect(post, now) {
	if (post.problem || isFinished(post)) {
		return;
	}
	try {
		if (isStarted(post)) {
			post.unchanged = isSameAsCopy(post);
			return;
		}
		post.materialProblem = findProblem(post);
		if (post.materialProblem) {
			return;
		}
		post.unchanged = isSameAsCopy(post);
		if (!post.unchanged && isSettling(post, now)) {
			post.isSettling = true;
			post.materialProblem = '剛更新，等檔案 5 分鐘沒有變動後再處理';
		}
	} catch (error) {
		post.unchanged = false;
		post.materialProblem = `檔案無法讀取：${error.message}`;
	}
}

// 複製資料夾會連同編號一起複製，無法分辨哪一份才是原本的，所以都停下來
function markDuplicates(posts, donePosts) {
	const all = [...posts, ...donePosts];
	for (const post of posts.filter((item) => item.status.id && !isFinished(item))) {
		const same = all.find((item) => item !== post && item.status.id === post.status.id);
		if (same) {
			post.duplicateOf = same.name;
		}
	}
	for (const post of posts.filter((item) => item.duplicateOf)) {
		post.problem = `和「${post.duplicateOf}」是同一篇（可能是複製的資料夾），請移走多餘的那份`;
	}
}

// ---------- 狀態判斷 ----------
function statesOf(post) {
	return [post.status.fb.state, post.status.ig.state];
}

function isFinished(post) {
	return !post.problem && statesOf(post).every((state) => state === 'done');
}

// 至少一個平台已發出，或不確定是否已發出
function isStarted(post) {
	return statesOf(post).some((state) => state === 'done' || state === 'publishing');
}

function isStopped(post) {
	return (post.status.attempts || 0) >= MAX_ATTEMPTS;
}

function isApproved(post) {
	const { review } = post.status;
	return Boolean(review) && review.approved === review.version && post.unchanged;
}

// 每週的貼文只在當週有效；所有貼文都不能超過最晚發布時間
function deadlineOf(post) {
	const { schedule } = post.status;
	const weekEnd = schedule && schedule.kind === 'weekly' && schedule.week
		? toTime(addDays(schedule.week, 7)) - 1
		: Infinity;
	return Math.min(post.expiresAt, weekEnd);
}

function classify(post, now) {
	const { fb, ig, schedule } = post.status;
	const errors = [fb.error && `FB：${fb.error}`, ig.error && `IG：${ig.error}`].filter(Boolean).join('；');

	if (post.problem) {
		return { label: '需人工確認', note: post.problem };
	}
	if (isFinished(post)) {
		return { label: '已發布', note: '' };
	}
	if (statesOf(post).includes('publishing')) {
		return { label: '需人工確認', note: `無法確定是否已發出，請到 FB、IG 查看後修改 status.json。${errors}` };
	}
	if (isStarted(post)) {
		if (post.materialProblem) {
			return { label: '部分發布（暫停補發）', note: post.materialProblem };
		}
		if (!isApproved(post)) {
			return { label: '部分發布（暫停補發）', note: '素材和通過審核的內容不同，請改回原本的內容，或自行補發' };
		}
		if (now > deadlineOf(post)) {
			return { label: '部分發布（已逾期）', note: errors };
		}
		if (isStopped(post)) {
			return { label: '部分發布（停止重試）', note: errors };
		}
		return { label: '部分發布，待補發', note: errors, ready: true };
	}
	if (isStopped(post)) {
		return { label: '發布失敗（停止重試）', note: errors };
	}
	if (post.materialProblem) {
		return { label: '素材有問題', note: post.materialProblem };
	}
	if (now > post.expiresAt) {
		return { label: '已過期', note: `已超過最晚發布時間 ${formatTime(post.expiresAt)}，不會發布` };
	}
	if (!post.unchanged) {
		return { label: '排隊中', note: '還沒輪到，排定日期後送審' };
	}
	if (!isApproved(post)) {
		return { label: '待審核', note: '' };
	}
	if (schedule.kind === 'rush' && !schedule.date) {
		return { label: '排不進去', note: '最晚發布時間前沒有空檔，請自行發布，或延後最晚發布時間' };
	}
	return { label: errors ? '發布失敗，待重試' : '待發布', note: errors, ready: Boolean(schedule.date) };
}

// ---------- 排程 ----------
// 從本週排到月底；每月 20 日起排到下個月底
function listSlots(now, config) {
	const today = toDate(now);
	const [year, month, day] = today.split('-').map(Number);
	const end = new Date(Date.UTC(year, month + (day >= BATCH_DAY ? 1 : 0), 1)).toISOString().slice(0, 10);
	const slots = [];
	let week = mondayOf(today);
	do {
		slots.push({ week, date: addDays(week, config.weekday - 1) });
		week = addDays(week, 7);
	} while (addDays(week, config.weekday - 1) < end);
	return slots;
}

// 最近一個沒有其他貼文的日子；最晚發布時間前沒有空檔時回傳空字串
function pickRushDate(post, others, now, config) {
	const today = toDate(now);
	const isTaken = (date) => others.some((item) => item.status.publishedOn === date
		|| (!isStarted(item) && !isStopped(item) && now <= item.expiresAt && item.status.schedule && item.status.schedule.date === date));
	let date = now < toTime(today, config.minutes) ? today : addDays(today, 1);
	while (toTime(date, config.minutes) <= post.expiresAt) {
		if (!isTaken(date)) {
			return date;
		}
		date = addDays(date, 1);
	}
	return '';
}

function plan(posts, donePosts, now, config) {
	const all = [...posts, ...donePosts];
	const active = posts.filter((post) => !post.problem && !isStarted(post) && !isStopped(post));

	for (const post of active) {
		const { tag, kind, date } = post.tag;
		const { schedule } = post.status;
		if (schedule && schedule.week) {
			const isOver = now >= toTime(addDays(schedule.week, 7));
			const isBroken = post.materialProblem && !post.isSettling && now >= toTime(schedule.date, config.minutes);
			// 當週沒發出、已過期，或到了發布時間素材仍有問題：讓出這一週並重新排隊，已通過的不用重審
			if (isOver || isBroken || now > post.expiresAt) {
				Object.assign(schedule, { date: '', week: '' });
			}
		}
		if (!post.tag.problem && (!schedule || schedule.tag !== tag)) {
			post.status.schedule = { tag, kind, date, week: '' };
		}
	}

	const usable = active.filter((post) => !post.materialProblem && now <= post.expiresAt);
	const missing = [];
	for (const slot of listSlots(now, config)) {
		const isTaken = all.some((post) => {
			const { schedule, week } = post.status;
			return (schedule ? schedule.week : week) === slot.week;
		});
		if (isTaken) {
			continue;
		}
		const next = usable.find((post) => post.tag.kind === 'weekly' && !post.status.schedule.week
			&& post.expiresAt >= toTime(slot.date, config.minutes));
		if (next) {
			Object.assign(next.status.schedule, slot);
		} else {
			missing.push(slot.date);
		}
	}

	for (const post of usable) {
		const { schedule } = post.status;
		if (!post.unchanged && (schedule.kind !== 'weekly' || schedule.week)) {
			submit(post, now);
		} else if (schedule.kind === 'rush' && !schedule.date && isApproved(post)) {
			schedule.date = pickRushDate(post, all.filter((item) => item !== post), now, config);
		}
	}
	return missing;
}

// 建立新的送審版本；舊版本的通過紀錄隨之失效
function submit(post, now) {
	const { status } = post;
	post.oldCopy = status.review ? copyDirOf(post) : '';
	status.id = status.id || `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	status.review = { version: status.review ? status.review.version + 1 : 1, approved: null, submittedAt: formatTime(now) };
	// 資料夾已存在時換下一個版本號，不清空來路不明的檔案
	while (fs.existsSync(copyDirOf(post))) {
		status.review.version += 1;
	}
	if (status.schedule.kind === 'rush') {
		status.schedule.date = '';
	}
	post.needsCopy = true;
	post.unchanged = true;
}

// 先寫好副本再更新 status.json，中途當機時下次會重新送審
function savePlan(post) {
	if (config.dryRun || !post.status.review) {
		return;
	}
	try {
		if (post.needsCopy) {
			const target = copyDirOf(post);
			fs.mkdirSync(target);
			for (const name of sourceFiles(post)) {
				fs.copyFileSync(path.join(post.dir, name), path.join(target, name));
			}
		}
		saveStatus(post);
	} catch (error) {
		post.unchanged = false;
		post.materialProblem = `無法儲存送審資料：${error.message}`;
		return;
	}
	try {
		if (post.oldCopy) {
			removeCopy(post.oldCopy);
		}
	} catch (error) {
		// 舊副本刪不掉只會占空間，不影響發布
	}
}

// ---------- Meta API ----------
function callApi(config, method, apiPath, params, photo) {
	const boundary = `----social${Date.now()}${Math.random().toString(16).slice(2)}`;
	const chunks = [];
	let query = '';

	if (method === 'GET') {
		query = '?' + Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
	} else {
		for (const [key, value] of Object.entries(params)) {
			chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
		}
		if (photo) {
			chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="source"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
			chunks.push(photo, Buffer.from('\r\n'));
		}
		chunks.push(Buffer.from(`--${boundary}--\r\n`));
	}
	const body = Buffer.concat(chunks);
	const headers = { Authorization: `Bearer ${config.token}` };
	if (method !== 'GET') {
		headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
		headers['Content-Length'] = body.length;
	}

	return new Promise((resolve, reject) => {
		// uncertain：伺服器可能已處理，只是沒收到明確結果
		const fail = (message, uncertain) => reject(Object.assign(new Error(message), { uncertain }));
		const request = https.request({
			hostname: 'graph.facebook.com',
			path: `/${config.version}/${apiPath}${query}`,
			method,
			headers,
			timeout: 60 * 1000,
		}, (response) => {
			const received = [];
			response.on('data', (chunk) => received.push(chunk));
			response.on('error', (error) => fail(`連線中斷：${error.message}`, true));
			response.on('end', () => {
				let data;
				try {
					data = JSON.parse(Buffer.concat(received).toString('utf8'));
				} catch (error) {
					fail(`Meta 回應無法解析（HTTP ${response.statusCode}）`, true);
					return;
				}
				if (data.error || response.statusCode >= 400) {
					const info = data.error || {};
					const uncertain = response.statusCode >= 500 || info.code === 1 || info.code === 2;
					const message = info.error_user_msg || info.message || '未知錯誤';
					fail(`${message}（代碼 ${info.code || response.statusCode}）`, uncertain);
					return;
				}
				if (method === 'POST' && !data.id) {
					fail('Meta 回應成功但沒有提供 ID', true);
					return;
				}
				resolve(data);
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`連線失敗：${error.message}`, true));
		request.end(body);
	});
}

function wait(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForContainer(config, id) {
	for (let count = 0; count < 20; count++) {
		const data = await callApi(config, 'GET', id, { fields: 'status_code,status' });
		if (data.status_code === 'FINISHED') {
			return;
		}
		if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
			throw new Error(`IG 無法處理照片：${data.status || data.status_code}`);
		}
		await wait(3000);
	}
	throw new Error('IG 處理照片逾時');
}

async function uploadPhotos(config, contents) {
	const ids = [];
	for (const content of contents) {
		const data = await callApi(config, 'POST', `${config.pageId}/photos`, { published: 'false' }, content);
		ids.push(data.id);
	}
	return ids;
}

async function createIgContainer(config, post) {
	const urls = [];
	for (const id of post.status.photoIds) {
		const data = await callApi(config, 'GET', id, { fields: 'images' });
		const largest = [...data.images].sort((a, b) => b.width - a.width)[0];
		urls.push(largest.source);
	}
	if (urls.length === 1) {
		const data = await callApi(config, 'POST', `${config.igId}/media`, { image_url: urls[0], caption: post.caption });
		await waitForContainer(config, data.id);
		return data.id;
	}
	const children = [];
	for (const url of urls) {
		const data = await callApi(config, 'POST', `${config.igId}/media`, { image_url: url, is_carousel_item: 'true' });
		await waitForContainer(config, data.id);
		children.push(data.id);
	}
	const parent = await callApi(config, 'POST', `${config.igId}/media`, {
		media_type: 'CAROUSEL',
		children: children.join(','),
		caption: post.caption,
	});
	await waitForContainer(config, parent.id);
	return parent.id;
}

// 先記錄「發布中」再送出；若中途當機或結果不明，會停在發布中，等人工確認，不會自動重發
async function publishTo(post, platform, send) {
	if (Date.now() > deadlineOf(post)) {
		post.status[platform] = { state: 'failed', error: '已超過可發布的時間，沒有送出' };
		saveStatus(post);
		return;
	}
	if (!isStarted(post)) {
		post.status.publishedOn = toDate(Date.now());
	}
	post.status[platform] = { state: 'publishing', at: formatTime(Date.now()) };
	saveStatus(post);
	let id;
	try {
		id = (await send()).id;
	} catch (error) {
		post.status[platform].state = error.uncertain ? 'publishing' : 'failed';
		post.status[platform].error = error.message;
		saveStatus(post);
		return;
	}
	post.status[platform] = { state: 'done', id, at: formatTime(Date.now()) };
	saveStatus(post);
}

async function addLink(config, post, platform, field) {
	const target = post.status[platform];
	if (target.state !== 'done' || target.link) {
		return;
	}
	try {
		target.link = (await callApi(config, 'GET', target.id, { fields: field }))[field];
		saveStatus(post);
	} catch (error) {
		// 拿不到連結不影響發布結果
	}
}

async function publish(config, post) {
	const { status } = post;
	// 先把通過審核的副本讀進記憶體再核對一次；上傳途中檔案被改也不會發出沒審核的內容
	const caption = readText(path.join(copyDirOf(post), 'text.txt')).trim();
	const contents = post.photos.map((photo) => readPhoto(path.join(copyDirOf(post), photo)).content);
	if (!isSameAsCopy(post)) {
		post.unchanged = false;
		return;
	}
	post.caption = caption;
	status.attempts = (status.attempts || 0) + 1;
	saveStatus(post);

	let containerId;
	try {
		// FB 已發出時沿用已上傳的照片，否則重新上傳，避免使用過期的暫存照片
		if (status.fb.state !== 'done') {
			status.photoIds = await uploadPhotos(config, contents);
			saveStatus(post);
		}
		// 先讓 IG 檢查照片，通過後兩邊才開始發布
		if (status.ig.state !== 'done') {
			containerId = await createIgContainer(config, post);
		}
	} catch (error) {
		const platform = status.ig.state === 'done' ? 'fb' : 'ig';
		status[platform] = { state: 'failed', error: `準備照片失敗，尚未發布：${error.message}` };
		saveStatus(post);
		return;
	}

	if (status.fb.state !== 'done') {
		const params = { message: post.caption };
		status.photoIds.forEach((id, index) => {
			params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id });
		});
		await publishTo(post, 'fb', () => callApi(config, 'POST', `${config.pageId}/feed`, params));
	}
	if (status.ig.state !== 'done') {
		await publishTo(post, 'ig', () => callApi(config, 'POST', `${config.igId}/media_publish`, { creation_id: containerId }));
	}
	if ([status.fb.state, status.ig.state].includes('done')) {
		writeFileSafely(path.join(post.dir, 'published.txt'), post.caption);
	}
	await addLink(config, post, 'fb', 'permalink_url');
	await addLink(config, post, 'ig', 'permalink');
}

// ---------- 主流程 ----------
function moveFinished(now) {
	const notes = [];
	for (const post of listPosts(ROOT).filter(isFinished)) {
		let target = path.join(DONE_DIR, post.name);
		if (fs.existsSync(target)) {
			target = `${target}-${now}`;
		}
		try {
			fs.mkdirSync(DONE_DIR, { recursive: true });
			fs.renameSync(post.dir, target);
		} catch (error) {
			notes.push(`「${post.name}」已發布，但資料夾暫時無法移動，下次再試`);
		}
	}
	return notes;
}

// 今天有指定的貼文還沒到時間時，其他貼文先等它
function isReserved(posts, now, config) {
	const today = toDate(now);
	return posts.some((post) => post.tag.kind === 'fixed' && post.tag.date === today && !isStarted(post)
		&& classify(post, now).ready && post.status.schedule.date === today && !isDue(post, now, config));
}

function isDue(post, now, config) {
	return now >= toTime(post.status.schedule.date, config.minutes);
}

// 當天指定的先發，再來是其他加發，最後是每週的貼文；同類中快過期的先發
function compareDue(a, b, today) {
	const rank = ({ tag }) => {
		if (tag.kind === 'weekly') {
			return 2;
		}
		return tag.kind === 'fixed' && tag.date === today ? 0 : 1;
	};
	const compare = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
	return rank(a) - rank(b)
		|| compare(a.expiresAt, b.expiresAt)
		|| compare(a.status.schedule.date, b.status.schedule.date);
}

// 同一天最多發一篇，其他到期的貼文延到隔天
function postpone(posts, now, config) {
	const tomorrow = addDays(toDate(now), 1);
	for (const post of posts) {
		const { schedule } = post.status;
		if (schedule.kind === 'weekly' && tomorrow >= addDays(schedule.week, 7)) {
			continue;
		}
		schedule.date = tomorrow;
		saveStatus(post);
	}
}

async function run(config, now) {
	const today = toDate(now);
	const notes = config.dryRun ? [] : moveFinished(now);
	const posts = listPosts(ROOT);
	const donePosts = listPosts(DONE_DIR);
	markDuplicates(posts, donePosts);
	posts.forEach((post) => inspect(post, now));

	const before = new Map(posts.map((post) => [post, JSON.stringify(post.status)]));
	const missing = plan(posts, donePosts, now, config);
	posts.filter((post) => JSON.stringify(post.status) !== before.get(post)).forEach(savePlan);

	const isDayUsed = (date) => [...posts, ...donePosts].some((post) => post.status.publishedOn === date && isStarted(post));
	const listDue = () => posts
		.filter((post) => !isStarted(post) && classify(post, now).ready && isDue(post, now, config))
		.sort((a, b) => compareDue(a, b, today));
	if (isDayUsed(today)) {
		postpone(listDue(), now, config);
	}
	// 補發另一個平台不算新的一篇，沒有新貼文要發時才處理
	// 但下次檢查前就會過期的補發要先處理
	const retries = posts
		.filter((item) => isStarted(item) && classify(item, now).ready)
		.sort((a, b) => (deadlineOf(a) < deadlineOf(b) ? -1 : 1));
	const isUrgent = retries.length && deadlineOf(retries[0]) < now + CHECK_INTERVAL;
	const newPost = isDayUsed(today) || isReserved(posts, now, config) ? undefined : listDue()[0];
	const post = isUrgent ? retries[0] : newPost || retries[0];

	const waiting = posts.filter((item) => classify(item, now).label === '待審核');
	if (waiting.length) {
		notes.push(`待審核：${waiting.map((item) => `「${item.name}」`).join('、')}`);
	}
	if (!post) {
		notes.push('目前沒有已通過且到期的貼文');
		return { notes, posts, donePosts, missing };
	}
	if (config.dryRun) {
		notes.push(`【試跑】現在會發布「${post.name}」`);
		return { notes, posts, donePosts, missing, preview: { 照片: post.photos, 文案: post.caption } };
	}
	await publish(config, post);
	const result = classify(post, now);
	notes.push(`「${post.name}」${result.label}${result.note ? `：${result.note}` : ''}`);
	// 上傳可能跨過午夜，重新取得時間
	const finishedAt = Date.now();
	if (isDayUsed(toDate(finishedAt))) {
		postpone(listDue(), finishedAt, config);
	}
	notes.push(...moveFinished(now));
	return { notes, posts, donePosts, missing };
}

function describeReview(post) {
	const { review } = post.status;
	if (!review) {
		return '未送審';
	}
	if (isFinished(post) || isApproved(post)) {
		return `已通過（第 ${review.version} 版）`;
	}
	return post.unchanged ? `待審核（第 ${review.version} 版）` : '需重新送審';
}

function buildOverview({ posts, donePosts, missing }, now) {
	const rows = [...posts, ...donePosts].map((post) => {
		const result = classify(post, now);
		const { fb, ig, schedule } = post.status;
		return {
			資料夾名稱: post.name,
			預定日期: (schedule && schedule.date) || '',
			狀態: result.label,
			審核狀態: describeReview(post),
			說明: result.note,
			文案: post.caption,
			照片數: post.photos.length,
			發布時間: ig.state === 'done' ? ig.at : fb.state === 'done' ? fb.at : '',
			FB連結: fb.link || '',
			IG連結: ig.link || '',
		};
	});
	for (const date of missing) {
		rows.push({
			資料夾名稱: '（缺素材）',
			預定日期: date,
			狀態: '缺素材',
			審核狀態: '',
			說明: '這一週還沒有貼文',
			文案: '',
			照片數: 0,
			發布時間: '',
			FB連結: '',
			IG連結: '',
		});
	}
	// 未發布的依預定日期排在前面，沒有日期的在後，已發布的排最後
	const keyOf = (row) => `${row.狀態 === '已發布' ? 1 : 0}${row.預定日期 || '9999'}`;
	rows.sort((a, b) => (keyOf(a) === keyOf(b)
		? a.資料夾名稱.localeCompare(b.資料夾名稱, 'zh-Hant', { numeric: true })
		: keyOf(a) < keyOf(b) ? -1 : 1));
	return rows.length ? rows : [{ 資料夾名稱: '（目前沒有素材）' }];
}

function acquireLock(now) {
	if (fs.existsSync(LOCK_FILE)) {
		const lockedAt = Number(readText(LOCK_FILE)) || fs.statSync(LOCK_FILE).mtimeMs;
		if (now - lockedAt > LOCK_EXPIRE) {
			fs.unlinkSync(LOCK_FILE);
		}
	}
	try {
		fs.writeFileSync(LOCK_FILE, String(now), { flag: 'wx' });
		return true;
	} catch (error) {
		if (error.code === 'EEXIST') {
			return false;
		}
		throw error;
	}
}

const config = readConfig();
const now = Date.now();
if (!fs.existsSync(ROOT)) {
	throw new Error('找不到 materials 資料夾，請確認 docker-compose.yml 的掛載設定');
}
if (!acquireLock(now)) {
	return [{ json: { 結果: ['另一次檢查正在執行，本次略過'], updateOverview: false, rows: [] } }];
}
try {
	const result = await run(config, now);
	const { notes, preview } = result;
	const rows = buildOverview(result, now);
	const snapshot = JSON.stringify(rows);
	const isSame = fs.existsSync(OVERVIEW_FILE) && fs.existsSync(CACHE_FILE) && readText(CACHE_FILE) === snapshot;
	return [{
		json: {
			模式: config.dryRun ? '試跑' : '正式發布',
			本週: mondayOf(toDate(now)),
			結果: notes,
			預覽: preview || null,
			updateOverview: !isSame,
			rows,
		},
	}];
} finally {
	fs.unlinkSync(LOCK_FILE);
}
