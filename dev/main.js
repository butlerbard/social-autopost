// 檢查素材 → 判斷本週是否該發文 → 發布到 FB、IG → 產生總覽資料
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
const LOCK_EXPIRE = 20 * MINUTE;
const MAX_ATTEMPTS = 5;
const MAX_PHOTOS = 10;
const MAX_PHOTO_SIZE = 8 * 1024 * 1024;
const MAX_CAPTION = 2200;
const MAX_HASHTAGS = 30;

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

// ---------- 時間（一律以台灣時間計算，一週從週一開始） ----------
function getWeek(now, config) {
	const local = new Date(now + TAIPEI_OFFSET);
	const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
	const monday = midnight - ((local.getUTCDay() + 6) % 7) * DAY;
	const publishAt = monday + (config.weekday - 1) * DAY + config.minutes * MINUTE;
	return {
		key: new Date(monday).toISOString().slice(0, 10),
		isDue: local.getTime() >= publishAt,
	};
}

function formatTime(time) {
	return new Date(time + TAIPEI_OFFSET).toISOString().slice(0, 16).replace('T', ' ');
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
	writeFileSafely(path.join(post.dir, 'status.json'), JSON.stringify(post.status, null, '\t'));
}

function readPhoto(file) {
	const content = fs.readFileSync(file);
	const isJpeg = content.length > 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff;
	return { content, isJpeg };
}

function isValidStatus(status) {
	const states = ['pending', 'publishing', 'done', 'failed'];
	return Boolean(status) && typeof status === 'object'
		&& [status.fb, status.ig].every((item) => item && states.includes(item.state));
}

function newPost(name, dir) {
	return {
		name,
		dir,
		status: { fb: { state: 'pending' }, ig: { state: 'pending' } },
		caption: '',
		photos: [],
		unsupported: [],
		problem: '',
	};
}

function loadPost(name, dir) {
	const post = newPost(name, dir);
	const files = fs.readdirSync(dir);
	const statusFile = path.join(dir, 'status.json');

	if (files.includes('status.json')) {
		let status = null;
		try {
			status = JSON.parse(readText(statusFile));
		} catch (error) {
			// 無法解析時視為內容異常，由下方統一處理
		}
		if (isValidStatus(status)) {
			post.status = status;
		} else {
			post.problem = 'status.json 內容異常，請先確認是否已發布';
		}
	}

	// 已發出其中一個平台後，固定沿用當時的文案
	const captionFile = files.includes('published.txt') ? 'published.txt' : 'text.txt';
	if (files.includes(captionFile)) {
		post.caption = readText(path.join(dir, captionFile)).trim();
	}
	post.photos = files
		.filter((file) => /\.jpe?g$/i.test(file) && !file.startsWith('.'))
		.sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
	post.unsupported = files.filter((file) => /\.(png|heic|heif|webp|gif|bmp|tiff?|mp4|mov)$/i.test(file));
	return post;
}

// 單一資料夾讀取失敗時只停下該篇，不影響其他貼文
function tryLoadPost(name, dir) {
	try {
		return loadPost(name, dir);
	} catch (error) {
		return { ...newPost(name, dir), problem: `資料夾無法讀取：${error.message}` };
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

function findProblem(post, now) {
	if (post.problem) {
		return post.problem;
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
	const targets = [post.dir, ...['text.txt', ...post.photos].map((file) => path.join(post.dir, file))];
	if (targets.some((target) => Math.abs(now - fs.statSync(target).mtimeMs) < STABLE_TIME)) {
		return '剛更新，等檔案 5 分鐘沒有變動後再處理';
	}
	return '';
}

// ---------- 狀態判斷 ----------
function classify(post, weekKey, now) {
	const { fb, ig, week, attempts } = post.status;
	const states = [fb.state, ig.state];
	const errors = [fb.error && `FB：${fb.error}`, ig.error && `IG：${ig.error}`].filter(Boolean).join('；');

	if (post.problem) {
		return { label: '需人工確認', note: post.problem };
	}
	if (states.every((state) => state === 'done')) {
		return { label: '已發布', note: '', finished: true };
	}
	if (states.includes('publishing')) {
		return { label: '需人工確認', note: `無法確定是否已發出，請到 FB、IG 查看後修改 status.json。${errors}` };
	}
	if (states.includes('done')) {
		if (week !== weekKey) {
			return { label: '部分發布（已逾期）', note: errors };
		}
		if (attempts >= MAX_ATTEMPTS) {
			return { label: '部分發布（停止重試）', note: errors };
		}
		return { label: '部分發布，待補發', note: errors, ready: true };
	}
	if (attempts >= MAX_ATTEMPTS) {
		return { label: '發布失敗（停止重試）', note: errors };
	}
	let problem;
	try {
		problem = findProblem(post, now);
	} catch (error) {
		problem = `檔案無法讀取：${error.message}`;
	}
	if (problem) {
		return { label: '素材有問題', note: problem };
	}
	return { label: errors ? '發布失敗，待重試' : '待發布', note: errors, ready: true };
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

async function uploadPhotos(config, post) {
	const ids = [];
	for (const photo of post.photos) {
		const { content } = readPhoto(path.join(post.dir, photo));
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

async function publish(config, post, weekKey) {
	const { status } = post;
	status.attempts = (status.attempts || 0) + 1;
	status.week = weekKey;
	saveStatus(post);

	let containerId;
	try {
		// FB 已發出時沿用已上傳的照片，否則重新上傳，避免使用過期的暫存照片
		if (status.fb.state !== 'done') {
			status.photoIds = await uploadPhotos(config, post);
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
function moveFinished(weekKey, now) {
	const notes = [];
	for (const post of listPosts(ROOT).filter((item) => classify(item, weekKey, now).finished)) {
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

async function run(config, now) {
	const week = getWeek(now, config);
	const notes = config.dryRun ? [] : moveFinished(week.key, now);
	const posts = listPosts(ROOT);
	const thisWeek = [...posts, ...listPosts(DONE_DIR)].filter((post) => post.status.week === week.key);
	const ready = posts.filter((post) => classify(post, week.key, now).ready);
	const post = thisWeek.length ? ready.find((item) => thisWeek.includes(item)) : ready[0];

	if (!post) {
		notes.push(thisWeek.length ? '本週的貼文已處理，沒有需要補發的項目' : '沒有可發布的素材');
		return { notes, week };
	}
	if (config.dryRun) {
		notes.push(`【試跑】${week.isDue ? '現在會發布' : '發布時間未到，下一篇是'}「${post.name}」`);
		return { notes, week, preview: { 照片: post.photos, 文案: post.caption } };
	}
	if (!week.isDue) {
		notes.push(`發布時間未到，下一篇是「${post.name}」`);
		return { notes, week };
	}
	await publish(config, post, week.key);
	const result = classify(post, week.key, now);
	notes.push(`「${post.name}」${result.label}${result.note ? `：${result.note}` : ''}`);
	notes.push(...moveFinished(week.key, now));
	return { notes, week };
}

function buildOverview(weekKey, now) {
	const rows = [...listPosts(ROOT), ...listPosts(DONE_DIR)].map((post) => {
		const result = classify(post, weekKey, now);
		const { fb, ig } = post.status;
		return {
			資料夾名稱: post.name,
			文案: post.caption,
			照片數: post.photos.length,
			狀態: result.label,
			說明: result.note,
			發布時間: ig.state === 'done' ? ig.at : fb.state === 'done' ? fb.at : '',
			FB連結: fb.link || '',
			IG連結: ig.link || '',
		};
	});
	rows.sort((a, b) => a.資料夾名稱.localeCompare(b.資料夾名稱, 'zh-Hant', { numeric: true }));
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
	const { notes, week, preview } = await run(config, now);
	const rows = buildOverview(week.key, now);
	const snapshot = JSON.stringify(rows);
	const isSame = fs.existsSync(OVERVIEW_FILE) && fs.existsSync(CACHE_FILE) && readText(CACHE_FILE) === snapshot;
	return [{
		json: {
			模式: config.dryRun ? '試跑' : '正式發布',
			本週: week.key,
			結果: notes,
			預覽: preview || null,
			updateOverview: !isSame,
			rows,
		},
	}];
} finally {
	fs.unlinkSync(LOCK_FILE);
}
