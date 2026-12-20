// 逐段檢查 JPG，不完整或資料明顯損壞時回傳 null
function parseJpeg(content) {
	if (content.length < 4 || content[0] !== 0xff || content[1] !== 0xd8) {
		return null;
	}
	const info = { width: 0, height: 0, components: 0, segments: [], scanAt: 0, end: 0 };
	let position = 2;
	while (position + 4 <= content.length || content[position + 1] === 0xd9) {
		const marker = content[position + 1];
		if (content[position] !== 0xff) {
			return null;
		}
		if (marker === 0xff) {
			position += 1; // 標記前可以有填充的 FF
			continue;
		}
		if (marker === 0xd9) {
			info.end = position + 2;
			return info.scanAt && info.width && info.height ? info : null;
		}
		if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || (marker >= 0xf0 && marker !== 0xfe)) {
			return null;
		}
		const end = position + 2 + content.readUInt16BE(position + 2);
		if (end > content.length) {
			return null;
		}
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
			if (end < position + 10) {
				return null;
			}
			info.height = content.readUInt16BE(position + 5);
			info.width = content.readUInt16BE(position + 7);
			info.components = content[position + 9];
		}
		if (!info.scanAt) {
			info.segments.push({ marker, start: position, end });
		}
		position = end;
		if (marker === 0xda) {
			info.scanAt = info.scanAt || end;
			// 壓縮資料裡的 FF 後面只會是 00 或 D0～D7，其他就是下一段
			do {
				position = content.indexOf(0xff, position);
				if (position < 0 || position + 1 >= content.length) {
					return null;
				}
				position += 2;
			} while (content[position - 1] === 0 || (content[position - 1] >= 0xd0 && content[position - 1] <= 0xd7));
			position -= 2;
		}
	}
	return null;
}
