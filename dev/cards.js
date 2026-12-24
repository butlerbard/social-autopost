// ---------- 主題圖卡：文字、排版和畫好後的檢查 ----------
const CARD_FILE = /^圖卡-[1-9]\d*\.jpg$/;
const CARD_ROWS = 11; // 內文最多幾行，和 build.js 的「畫圖卡」一致；28px 約可放 300 字（題材重點的上限）
const CARD_FONT_NOTICE = '缺少圖卡字型，請執行 docker compose up -d --force-recreate';
const cardText = (value) => typeof value === 'string' && Boolean(value.trim());

function validCardStatus({ evergreen, cards }) {
	if (evergreen === undefined) {
		return cards === undefined;
	}
	if (!evergreen || typeof evergreen.slot !== 'string' || !isDate(evergreen.slot)
		|| !cardText(evergreen.theme) || !cardText(evergreen.topic)) {
		return false;
	}
	if (cards === undefined) {
		return true;
	}
	if (!cards || typeof cards.note !== 'string' || !/^[a-f0-9]{64}$/.test(cards.note)
		|| typeof cards.color !== 'string' || !/^#[\da-f]{6}$/i.test(cards.color)
		|| !Number.isSafeInteger(cards.version) || cards.version < 1
		|| !Number.isSafeInteger(cards.drawn) || cards.drawn < 0 || cards.drawn > cards.version
		|| !Number.isInteger(cards.fails) || cards.fails < 0 || cards.fails > 3 || typeof cards.error !== 'string') {
		return false;
	}
	const list = cards.items;
	return Array.isArray(list) && list.length >= 3 && list.length <= 5
		&& list.every((item, i) => item && cardText(item.title) && typeof item.body === 'string'
			&& (i === 0 ? item.kind === 'cover' : i < list.length - 1 ? item.kind === 'point'
				: item.kind === 'end' || (list.length === 5 && item.kind === 'point'))
			&& (item.kind !== 'point' || cardText(item.body)));
}

function topicTheme(text) {
	return (/^#[ \t]*圖卡主題[：:](.*)$/m.exec(text) || ['', ''])[1].trim();
}

function readCards(post, content) {
	if (!post.status.evergreen) {
		return;
	}
	const photos = post.photos.filter((name) => !CARD_FILE.test(name));
	if (photos.length) {
		post.photos = photos;
	} else {
		post.useCards = true;
	}
	const text = content ? content.toString('utf8') : '';
	post.cardTheme = topicTheme(text);
	post.series = post.cardTheme || post.status.evergreen.theme;
	post.sources = [...text.matchAll(/^#\s*出處[：:][ \t]*(\S+)/gm)].map((m) => m[1]);
	// 送審訊息用：網址加上文章日期，舊題材沒有記日期時寫不明
	post.sourceLines = [...text.matchAll(/^#\s*出處[：:][ \t]*(\S+)(?:[ \t]+（文章日期：(\d{4}-\d{2}-\d{2})）)?/gm)]
		.map((m) => `${m[1]} （文章日期：${m[2] || '不明'}）`);
	post.cardFields = post.note;
	post.noteHash = content && sha256(content);
}

function newCards(post, result) {
	const { topic, points } = post.cardFields;
	const short = (value, max, fallback) => cardText(value) && !/[\r\n]/.test(value) && [...value.trim()].length <= max ? value.trim() : fallback;
	const title = topic || post.status.evergreen.topic;
	const items = [{ kind: 'cover', title: short(result.cover, 10, title), body: '' }];
	const headings = Array.isArray(result.headings) ? result.headings : [];
	points.split('\n').slice(0, 4).forEach((body, i) => {
		items.push({ kind: 'point', title: short(headings[i], 10, `重點 ${i + 1}`), body });
	});
	if (items.length < 5) {
		const domains = post.sources.map((url) => url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]);
		items.push({ kind: 'end', title: short(result.question, 30, '你還想了解哪些故事？'), body: domains.length ? `資料來源：${[...new Set(domains)].join('、')}` : '' });
	}
	let color = '#2f5d50';
	try {
		const theme = parseSettings(readText(EVERGREEN_SETTINGS)).themes.find((item) => item.name === post.cardTheme);
		color = theme && theme.color || color;
	} catch (error) {
		// 沒有設定檔或設定錯誤時用預設色
	}
	const old = post.status.cards;
	return { note: post.noteHash, color, items, version: old ? old.version + 1 : 1, drawn: 0, fails: 0, error: '' };
}

// 避免把相同圖片的不同修改版本當成已審過，連最後發布前的重讀也要核對
function cardsReady(post) {
	const cards = post.status.cards;
	return cards && cards.note === post.noteHash && cards.drawn === cards.version
		&& post.photos.length === cards.items.length && post.photos.every((file, i) => file === `圖卡-${i + 1}.jpg`);
}

function sameCards(post) {
	return !post.useCards || (cardsReady(post) && post.status.review && post.status.review.cardVersion === post.status.cards.version);
}

function cardProblem(post) {
	const cards = post.status.cards;
	if (!post.useCards || cardsReady(post)) {
		return '';
	}
	return cards && cards.note === post.noteHash && cards.error
		? (cards.fails >= 3 ? '畫圖卡失敗 3 次，已停止：' : '等待畫圖卡：') + cards.error
		: '等待畫圖卡';
}

// 以 em 保守估算，中文、全形標點和大寫字母至少留一個字寬
function cardWidth(char) {
	if (char === ' ') return 0.3;
	if (/[0-9]/.test(char)) return 0.6;
	if (/[a-ln-vx-z]/.test(char)) return 0.7;
	if (char === 'W' || char === 'M') return 1.1;
	return 1;
}

// 單字或數字連同後面的標點一起排，避免句尾標點掉到下一行
function wrapCard(text, size, maxLines, width = 850) {
	const lines = [];
	for (const part of text.split('\n')) {
		const words = part.match(/(?:[a-zA-Z0-9０-９]+(?:[.,:/'’_-][a-zA-Z0-9０-９]+)*|.)[，。、；：！？…）》】」』％〉〕”’．,.!?;:)\]%]*/gu) || [];
		let line = '';
		let used = 0;
		for (const word of words) {
			const span = [...word].reduce((sum, char) => sum + cardWidth(char), 0) * size;
			if (span > width) return null;
			if (used + span > width) {
				lines.push(line.trimEnd());
				line = '';
				used = 0;
			}
			if (line || word.trim()) {
				line += word;
				used += span;
			}
		}
		lines.push(line.trimEnd());
	}
	return lines.length <= maxLines ? lines : null;
}

function layoutCard(item, i, series) {
	const fit = (text, sizes, count, width, height = Infinity) => {
		for (const size of sizes) {
			const lines = wrapCard(text, size, count, width);
			if (lines && (lines.length - 1) * Math.ceil(size * 1.55) <= height) return { size, lines };
		}
		throw new Error(`圖卡${i + 1}文字太長，最小字級仍放不下`);
	};
	const label = fit(series, [32, 28, 24], 1, 630);
	const title = fit(item.title, [82, 72, 64, 56, 48, 40], 2);
	const body = fit(item.body, [52, 46, 40, 36, 32, 28], CARD_ROWS, 850, 440);
	const gap = Math.ceil(body.size * 1.55);
	const top = 650 - Math.floor((body.lines.length - 1) * gap / 2);
	return {
		label: series, labelSize: label.size, title: title.lines.join('\n'), titleSize: title.size,
		// 封面沒有內文，標題放在畫面中間
		titleY: (title.lines.length === 1 ? 315 : 255) + (i === 0 && !item.body ? 230 : 0), bodySize: body.size,
		rows: Array.from({ length: CARD_ROWS }, (_, index) => ({ text: body.lines[index] || '', y: body.lines[index] ? top + gap * index : 660 })),
	};
}

// 先在副本套用整則訊息，全部能排版才存檔
function editCards(post, content) {
	const { cards } = post.status;
	const fail = (reason) => {
		holdPost(post);
		return `${reason}。這篇先暫停，沒有修改。寫法例如「圖卡1標題：新的標題」「圖卡2內文：新的內文」。`;
	};
	if (!post.useCards || !cards || cards.note !== post.noteHash || !post.status.review.cardVersion) {
		return fail('這篇目前沒有可修改的圖卡');
	}
	const items = cards.items.map((item) => ({ ...item }));
	const edits = [];
	for (const line of content.trim().split(/\r?\n/)) {
		if (/^\s*圖卡/.test(line)) {
			const match = /^\s*圖卡\s*([0-9０-９]+)\s*(標題|內文)\s*[：:](.*)$/.exec(line);
			if (!match) return fail('看不懂圖卡指令');
			const index = Number(match[1].normalize('NFKC')) - 1;
			if (!items[index]) return fail('沒有這張圖卡');
			edits.push({ index, key: match[2] === '標題' ? 'title' : 'body', value: match[3] });
		} else {
			edits[edits.length - 1].value += '\n' + line;
		}
	}
	for (const { index, key, value } of edits) {
		if (!value.trim()) return fail('圖卡文字不能空白');
		items[index][key] = value.trim();
		try {
			layoutCard(items[index], index, post.series);
		} catch (error) {
			return fail(error.message);
		}
	}
	Object.assign(cards, { items, version: cards.version + 1, fails: 0, error: '' });
	post.unchanged = false;
	holdPost(post);
	if (config.ai.on && !project) return '圖卡文字已保存，這篇先暫停發布。計畫設定.txt 修好後會重畫，請在新版按 ✅。';
	return '圖卡文字已更新，之前的通過已失效。下次檢查（每小時 30 分）會重畫，再過約 5 分鐘貼出新版，請在新版按 ✅。';
}

function reportCardError(post) {
	const cards = post.status.cards;
	if (cards.fails >= 3) {
		notify([{ post, key: `cards:${post.name}:${cards.note}:${cards.version}`, text: `「${post.name}」${cardProblem(post)}，請修改 note.txt 或圖卡文字後再試。` }]);
	}
}

function hasCardFonts() {
	return ['Bold', 'Regular'].every((weight) => fs.existsSync(`/home/node/.fonts/NotoSansTC-${weight}.otf`));
}

function prepareCards(posts, now) {
	if (config.dryRun || !project) return null;
	const dir = path.join(CONVERT_DIR, `${now}-cards${Math.random().toString(36).slice(2)}`);
	const jobs = [];
	const images = [];
	for (const post of posts) {
		if (!post.useCards || post.problem || !post.caption || !post.cardFields || !post.cardFields.points
			|| isStarted(post) || isAbandoned(post) || isStopped(post) || cardsReady(post)) continue;
		const { status } = post;
		try {
			if (!status.cards || status.cards.note !== post.noteHash) {
				status.cards = newCards(post, {});
			}
			const cards = status.cards;
			if (cards.fails >= 3) {
				reportCardError(post);
				continue;
			}
			if (!hasCardFonts()) {
				cards.error = CARD_FONT_NOTICE;
				notify([{ key: 'card-fonts', text: CARD_FONT_NOTICE }]);
				saveStatus(post);
				continue;
			}
			// 先記下這次嘗試，流程中斷也算一次。整組放好以前 drawn 一律無效
			cards.drawn = 0;
			cards.fails++;
			cards.error = '上次畫圖卡中斷';
			if (status.review) status.review.approved = null;
			const start = images.length;
			let batch;
			try {
				batch = cards.items.map((item, i) => ({
					...layoutCard(item, i, post.series), signature: project.signature, color: cards.color, page: `${i + 1} / ${cards.items.length}`,
					output: path.join(dir, `${start + i}.jpg`),
				}));
				fs.mkdirSync(dir, { recursive: true });
			} catch (error) {
				cards.error = error.message;
				saveStatus(post);
				reportCardError(post);
				continue;
			}
			saveStatus(post);
			jobs.push({ name: post.name, start, version: cards.version, note: cards.note, attempt: cards.fails });
			images.push(...batch);
		} catch (error) {
			post.materialProblem = `無法準備圖卡：${error.message}`;
		}
	}
	return jobs.length ? { dir, jobs, images } : null;
}

// 「完成送審」持有鎖時重讀。最後一次原子寫入 status.json 才讓整組生效
// 回傳這次畫好的圖卡（格式和 collectConverted 相同），同一次就能送審，不用等下一次檢查
function finishCards(batch) {
	const drawn = new Map();
	if (!batch || config.dryRun) return drawn;
	const posts = listPosts(ROOT);
	markDuplicates(posts, listPosts(DONE_DIR));
	for (const job of batch.jobs) {
		const post = posts.find((item) => item.name === job.name);
		if (!post || post.problem || !post.useCards || isStarted(post) || isAbandoned(post)) continue;
		const cards = post.status.cards;
		if (!cards || cards.version !== job.version || cards.note !== job.note || post.noteHash !== job.note
			|| cards.fails !== job.attempt || cards.drawn === cards.version) continue;
		const touched = folderTouched(post);
		try {
			const files = cards.items.map((item, i) => {
				const file = path.join(batch.dir, `${job.start + i}.jpg`);
				if (!fs.existsSync(file)) throw new Error(`缺少圖卡${i + 1}`);
				const data = fs.readFileSync(file);
				const info = parseJpeg(data);
				if (!info || info.end !== data.length) throw new Error(`圖卡${i + 1} JPG 不完整`);
				if (info.width !== 1080 || info.height !== 1080) throw new Error(`圖卡${i + 1} 尺寸不是 1080×1080`);
				return file;
			});
			files.forEach((file, i) => fs.renameSync(file, path.join(post.dir, `圖卡-${i + 1}.jpg`)));
			for (const file of post.photos) {
				if (Number(file.slice(3, -4)) > files.length) fs.unlinkSync(path.join(post.dir, file));
			}
			Object.assign(cards, { drawn: cards.version, fails: 0, error: '' });
		} catch (error) {
			cards.error = error.message;
			reportCardError(post);
		}
		saveStatus(post, { touched });
		if (cards.drawn !== cards.version) continue;
		const ready = listPosts(ROOT).find((item) => item.name === post.name);
		if (!ready || !ready.useCards || !cardsReady(ready)) continue;
		const contents = new Map(sourceFiles(ready).map((name) => [name, fs.readFileSync(path.join(ready.dir, name))]));
		const photos = ready.photos.map((name) => finishPhoto(contents.get(name)));
		// 不合格的交給下一次檢查照一般照片轉檔
		if (photos.every(Boolean)) {
			drawn.set(ready.dir, {
				key: convertKey(ready),
				source: Object.fromEntries([...contents].map(([name, content]) => [name, sha256(content)])),
				cardVersion: cards.version,
				photos: photos.map(({ content }) => content),
			});
		}
	}
	return drawn;
}
