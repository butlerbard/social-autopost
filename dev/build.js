// 把 dev/ 的程式包進 n8n 流程檔
// 用法：node dev/build.js
const fs = require('fs');
const path = require('path');
const code = (f) => fs.readFileSync(`${__dirname}/${f}`, 'utf8').trimEnd();
const node = (id, name, type, typeVersion, position, parameters, extra = {}) => ({
	id,
	name,
	type: `n8n-nodes-base.${type}`,
	typeVersion,
	position,
	parameters,
	...extra,
});
const codeNode = (id, name, position, jsCode, extra) =>
	node(id, name, 'code', 2, position, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode }, extra);
// main.js 用在三個節點，只有 STEP 不同；discord.js、ai.js、evergreen.js 放在「開始執行」之前，裡面的常數才能使用
const mainCode = (step) => {
	const marker = "const STEP = 'publish';";
	const start = '// ---------- 開始執行 ----------';
	const source = code('main.js');
	if (source.split(marker).length !== 2 || source.split(start).length !== 2) {
		throw new Error('main.js 找不到 STEP 設定或「開始執行」');
	}
	return `${source.replace(marker, `const STEP = '${step}';`).replace(start, () => `${code('discord.js')}\n\n${code('ai.js')}\n\n${code('evergreen.js')}\n\n${start}`)}\n\n${code('jpeg.js')}`;
};
// 在 n8n 畫面上，方塊下方顯示的說明（點開方塊的 Settings → Notes 也看得到）
const note = (text) => ({ notes: text, notesInFlow: true });
// 轉檔的任何一步出錯都要繼續走到「完成送審」，由它判斷哪一篇失敗
const keepGoing = { onError: 'continueRegularOutput', alwaysOutputData: true };
const main = (name) => ({ main: [[{ node: name, type: 'main', index: 0 }]] });
const wf = {
	name: '社群自動發文（第二階段）',
	nodes: [
		node('a1', '每小時檢查', 'scheduleTrigger', 1.2, [0, 0], {
			rule: { interval: [{ field: 'hours', hoursInterval: 1, triggerAtMinute: 30 }] },
		}, note('每小時 30 分執行。.env 的 PUBLISH_TIME 最晚 23:30 是依這個時間算的')),
		node('a2', 'n8n 啟動時檢查', 'n8nTrigger', 1, [0, 200], { events: ['init'] }),
		node('a3', '手動執行', 'manualTrigger', 1, [0, 400], {}),
		// 和每小時 30 分的發布檢查錯開
		node('a4', '每 5 分鐘讀取 Discord', 'scheduleTrigger', 1.2, [0, 700], {
			rule: { interval: [{ field: 'cronExpression', expression: '2-59/5 * * * *' }] },
		}),
		codeNode('d1', '讀取 Discord 回應', [260, 700], mainCode('discord'), note('讀取 ✅ ⏭️ ❌ 🔄 和留言、請 AI 重寫、貼出送審訊息和通知。不發布。程式原始碼：dev/main.js、discord.js、ai.js')),
		codeNode('b1', '檢查並發布', [260, 200], mainCode('publish'), note('檢查素材、排日期、請 AI 寫初稿、發布已通過且到期的貼文，再列出要轉檔的照片。設定看 .env，原始碼：dev/main.js')),
		node('c1', '有照片要轉檔？', 'if', 2.2, [520, 200], {
			conditions: {
				options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
				conditions: [{
					id: 'c1a',
					leftValue: '={{ Boolean($json.convert) }}',
					rightValue: '',
					operator: { type: 'boolean', operation: 'true', singleValue: true },
				}],
				combinator: 'and',
			},
			options: {},
		}),
		codeNode('c2', '列出照片', [780, 0], code('photos.js')),
		node('c3', '讀取照片', 'readWriteFile', 1, [1040, 0], { operation: 'read', fileSelector: '={{ $json.input }}', options: {} }, keepGoing),
		// 1.1 版用 GraphicsMagick，才能讀 HEIC。PNG 保留透明，其他用 JPG 保留色彩描述檔
		node('c4', '縮小並轉正', 'editImage', 1.1, [1300, 0], {
			operation: 'resize',
			dataPropertyName: 'data',
			width: 2048,
			height: 2048,
			resizeOption: 'onlyIfLarger',
			options: {
				format: "={{ $json.fileName.endsWith('.png') ? 'png' : 'jpeg' }}",
				// PNG 的數字是壓縮程度，數字小比較快，不影響畫質
				quality: "={{ $json.fileName.endsWith('.png') ? 10 : 100 }}",
			},
		}, keepGoing),
		codeNode('c5', '計算白邊', [1560, 0], `${code('border.js')}\n\n${code('jpeg.js')}`, keepGoing),
		// 2 版會移除拍攝資訊。旋轉 0 度是為了把透明背景補成白色
		node('c6', '補白並存成 JPG', 'editImage', 2, [1820, 0], {
			operation: 'multiStep',
			dataPropertyName: 'data',
			operations: {
				operations: [
					{ operation: 'rotate', rotate: 0, backgroundColor: '#ffffff' },
					{
						operation: 'border',
						borderWidth: '={{ $json.borderWidth }}',
						borderHeight: '={{ $json.borderHeight }}',
						borderColor: '#ffffff',
					},
					{ operation: 'resize', width: '={{ $json.width }}', height: '={{ $json.height }}', resizeOption: 'ignoreAspectRatio' },
				],
			},
			options: { format: 'jpeg', quality: 90 },
		}, keepGoing),
		node('c7', '暫存 JPG', 'readWriteFile', 1, [2080, 0], {
			operation: 'write',
			fileName: '={{ $json.output }}',
			dataPropertyName: 'data',
			options: {},
		}, keepGoing),
		codeNode('c8', '完成送審', [2340, 200], mainCode('submit'), note('檢查轉好的照片、建立送審副本，產生總覽.xlsx 的內容。送審訊息由「讀取 Discord 回應」貼出')),
		codeNode('b2', '總覽有變動才繼續', [2600, 200], code('rows.js')),
		node('b3', '轉成 Excel', 'convertToFile', 1.1, [2860, 200], {
			operation: 'xlsx',
			binaryPropertyName: 'data',
			options: { fileName: '總覽.xlsx', sheetName: '總覽' },
		}),
		node(
			'b4',
			'寫入總覽',
			'readWriteFile',
			1,
			[3120, 200],
			{ operation: 'write', fileName: '/files/materials/總覽.xlsx', dataPropertyName: 'data', options: {} },
			{ onError: 'continueRegularOutput' },
		),
		codeNode('b5', '記住總覽內容', [3380, 200], code('remember.js')),
	],
	connections: {
		每小時檢查: main('檢查並發布'),
		'n8n 啟動時檢查': main('檢查並發布'),
		手動執行: main('檢查並發布'),
		'每 5 分鐘讀取 Discord': main('讀取 Discord 回應'),
		檢查並發布: main('有照片要轉檔？'),
		'有照片要轉檔？': {
			main: [
				[{ node: '列出照片', type: 'main', index: 0 }],
				[{ node: '完成送審', type: 'main', index: 0 }],
			],
		},
		列出照片: main('讀取照片'),
		讀取照片: main('縮小並轉正'),
		縮小並轉正: main('計算白邊'),
		計算白邊: main('補白並存成 JPG'),
		'補白並存成 JPG': main('暫存 JPG'),
		'暫存 JPG': main('完成送審'),
		完成送審: main('總覽有變動才繼續'),
		總覽有變動才繼續: main('轉成 Excel'),
		'轉成 Excel': main('寫入總覽'),
		寫入總覽: main('記住總覽內容'),
	},
	settings: { executionOrder: 'v1', timezone: 'Asia/Taipei' },
	active: false,
};
fs.writeFileSync(
	path.join(__dirname, '../workflows/publish.json'),
	JSON.stringify(wf, null, '\t') + '\n',
	'utf8',
);
