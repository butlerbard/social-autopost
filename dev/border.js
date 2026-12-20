// 算出每張照片要補的白邊和最後的尺寸，並取出色彩描述檔
// IG 只接受 4:5～1.91:1，而且會依第一張的長寬比裁切同一篇的其他張，所以全部補成和第一張相同
const MAX_SIDE = 2048;
const MIN_RATIO = 4 / 5;
const MAX_RATIO = 1.91;

function readSize(content) {
	if (content.toString('latin1', 1, 4) === 'PNG') {
		return { width: content.readUInt32BE(16), height: content.readUInt32BE(20), profile: '' };
	}
	const info = parseJpeg(content);
	if (!info) {
		throw new Error('縮小後的照片不完整');
	}
	const profiles = info.segments
		.filter(({ marker, start }) => marker === 0xe2 && content.toString('latin1', start + 4, start + 15) === 'ICC_PROFILE')
		.map(({ start, end }) => content.subarray(start, end));
	// 灰階等其他描述檔不適用於轉好的彩色 JPG
	const isRgb = profiles.length && profiles[0].toString('latin1', 34, 38) === 'RGB ';
	return { width: info.width, height: info.height, profile: isRgb ? Buffer.concat(profiles).toString('base64') : '' };
}

function addBorder({ width, height }, first) {
	const ratio = width / height;
	const target = Math.min(MAX_RATIO, Math.max(MIN_RATIO, first.width / first.height));
	// 超出 IG 的範圍就要補（0.1% 是縮小時四捨五入的誤差）；只是和第一張相差不到 1% 就不補，避免出現細白線
	const isAllowed = ratio > MIN_RATIO * 0.999 && ratio < MAX_RATIO * 1.001;
	const isClose = isAllowed && Math.abs(ratio / target - 1) < 0.01;
	const borderWidth = !isClose && ratio < target ? Math.ceil((height * target - width) / 2) : 0;
	const borderHeight = !isClose && ratio > target ? Math.ceil((width / target - height) / 2) : 0;
	const full = [width + borderWidth * 2, height + borderHeight * 2];
	const scale = Math.min(1, MAX_SIDE / Math.max(...full));
	let [finalWidth, finalHeight] = full.map((value) => Math.max(1, Math.round(value * scale)));
	// 四捨五入可能剛好超出 IG 的範圍，差幾個像素直接調整
	if (finalWidth / finalHeight < MIN_RATIO) {
		finalWidth = Math.ceil(finalHeight * MIN_RATIO);
	}
	if (finalWidth / finalHeight > MAX_RATIO) {
		finalHeight = Math.ceil(finalWidth / MAX_RATIO);
	}
	return { borderWidth, borderHeight, width: finalWidth, height: finalHeight };
}

const { photos } = $('檢查並發布').first().json.convert;
const loaded = new Map();
for (const [index, { json, binary }] of $input.all().entries()) {
	if (!binary || !binary.data) {
		continue; // 前面的方塊讀不到或解不開
	}
	try {
		const id = json.fileName.split('.')[0];
		loaded.set(id, { binary, ...readSize(await this.helpers.getBinaryDataBuffer(index, 'data')) });
	} catch (error) {
		// 沒有輸出的照片，「完成送審」會當成轉檔失敗
	}
}
return photos
	.filter(({ id, post }) => loaded.has(id) && loaded.has(`${post}-0`))
	.map(({ id, post, output }) => {
		const { binary, profile, ...size } = loaded.get(id);
		return { json: { output, profile, ...addBorder(size, loaded.get(`${post}-0`)) }, binary };
	});
