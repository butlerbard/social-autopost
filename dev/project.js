// ---------- 計畫設定：取得鎖後讀一次，完成送審不再讀 ----------
const PROJECT_NAME = '計畫設定.txt';
const PROJECT_TEMPLATE = [
	'# ===== 計畫設定 =====',
	'# 用記事本填寫，存成 UTF-8，下次執行就會使用。# 開頭是說明。',
	'# 必填：計畫介紹（幫誰寫、介紹哪個地區，合計 500 字內）、圖卡署名（圖卡下方的一行字，約 30 個中文字內）。',
	'# 固定標籤每篇都加，最多 8 個。可選標籤讓 AI 挑選，最多 60 個。每篇合計最多 8 個。',
	'# 標籤只用文字、數字和底線，用空白、頓號或逗號分開，# 可省略。兩種標籤都可以留空。',
	'# 寫作要求可留空，合計 1,000 字內。計畫介紹和寫作要求要分行時，每行都要重寫項目名稱。',
	'# 例如：',
	'# 計畫介紹：向居民介紹社區的自然生態。',
	'# 圖卡署名：社區生態小組',
	'# 固定標籤：社區生態',
	'# 可選標籤：植物、昆蟲',
	'# 寫作要求：稱呼讀者為鄰居。',
	'',
	'計畫介紹：',
	'圖卡署名：',
	'固定標籤：',
	'可選標籤：',
	'寫作要求：',
	'',
].join('\r\n');

let project = null;

function parseProject(text) {
	const values = {};
	const lines = {};
	const limits = { 計畫介紹: 500, 寫作要求: 1000 };
	for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
		const at = '第 ' + (index + 1) + ' 行';
		if (/[\uFFFD\0]/.test(raw)) throw new Error(at + '不是 UTF-8，請用記事本另存成 UTF-8');
		const line = raw.trim();
		if (!line || /^[#＃]/.test(line)) continue;
		const match = /^(計畫介紹|圖卡署名|固定標籤|可選標籤|寫作要求)\s*[:：]\s*(.*)$/.exec(line);
		if (!match) throw new Error(at + '看不懂，請用「計畫介紹：」「圖卡署名：」「固定標籤：」「可選標籤：」或「寫作要求：」開頭');
		const [, label, value] = match;
		if (lines[label] && !limits[label]) throw new Error(at + '重複了「' + label + '」，只能寫一行');
		lines[label] = at;
		if (limits[label]) {
			const parts = values[label] || [];
			if (value) parts.push(value);
			if ([...parts.join('')].length > limits[label]) throw new Error(at + '的「' + label + '」合計超過 ' + limits[label] + ' 字');
			values[label] = parts;
		} else if (label === '圖卡署名') {
			if (!wrapCard(value, 28, 1, 855)) throw new Error(at + '的圖卡署名太長，請縮短到一行（約 30 個中文字）');
			values[label] = value;
		} else {
			const tags = new Set();
			const max = label === '固定標籤' ? MAX_TAGS : 60;
			for (const tag of value.split(/[\s、,，]+/).filter(Boolean)) {
				if (!/^[#＃]?[\p{L}\p{N}_]+$/u.test(tag)) throw new Error(at + '的「' + label + '」格式不對，除了開頭的 #，只能用文字、數字和底線');
				tags.add('#' + tag.replace(/^[#＃]/, ''));
			}
			if (tags.size > max) throw new Error(at + '的「' + label + '」最多 ' + max + ' 個');
			values[label] = [...tags];
		}
	}
	const missing = ['計畫介紹', '圖卡署名'].filter((label) => !values[label]?.length);
	if (missing.length) throw new Error('還沒填' + missing.map((label) => (lines[label] || '') + '「' + label + '」').join('、'));
	const fixed = values.固定標籤 || [];
	return {
		intro: '計畫介紹：' + values.計畫介紹.join('\n'),
		signature: values.圖卡署名,
		fixed,
		optional: fixed.length === MAX_TAGS ? [] : (values.可選標籤 || []).filter((tag) => !fixed.includes(tag)),
		writing: values.寫作要求?.length ? '寫作要求（和下方規則衝突時，以規則為準）：' + values.寫作要求.join('\n') : '',
	};
}

function loadProject() {
	if (!config.ai.on) return [];
	const file = path.join(ROOT, PROJECT_NAME);
	let text;
	try {
		if (!fs.existsSync(file)) fs.writeFileSync(file, PROJECT_TEMPLATE, { flag: 'wx' });
		text = readText(file);
	} catch (error) {
		text = null;
	}
	let reason = '無法讀取或建立檔案，請確認它不是資料夾，並檢查讀寫權限';
	if (text !== null) {
		try {
			project = parseProject(text);
			forgetNotices('project:');
			return [];
		} catch (error) {
			reason = error.message;
		}
	}
	const title = reason.startsWith('還沒填') ? '計畫設定還沒填好' : '請檢查計畫設定';
	const message = '⚠️ ' + title + '，AI 寫文案和主題圖卡已暫停。\n請打開 materials\\計畫設定.txt。' + reason + '。修好存檔後會自動繼續，已通過的貼文照常發布。';
	notify([{ key: 'project:' + reason, text: message }]);
	return [message];
}
