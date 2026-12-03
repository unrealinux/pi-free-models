/**
 * 图片输入。OpenAI chat 的视觉格式在所有相关通道上都是同一个：
 * content 数组里的 `{ type: "image_url", image_url: { url } }`，url 用 data URL。
 *
 * 单独成模块，好让自检直接验证编码，而不必拉起整个 CLI。
 *
 * @module image
 */
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";

const MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};

/** 单张图片的上限。再大只会让免费池更早 413，不如在本地就拒绝。 */
const MAX_BYTES = 20 * 1024 * 1024;

export interface ImagePart {
	type: "image_url";
	image_url: { url: string };
}

export function imagePartFor(path: string): ImagePart {
	const mime = MIME[extname(path).toLowerCase()];
	if (mime === undefined) {
		throw new Error(`unsupported image type: ${path} (use png, jpg, jpeg, webp, gif, or bmp)`);
	}
	const size = statSync(path).size;
	if (size === 0) throw new Error(`image is empty: ${path}`);
	if (size > MAX_BYTES) throw new Error(`image is larger than 20 MB: ${path}`);
	const data = readFileSync(path).toString("base64");
	return { type: "image_url", image_url: { url: `data:${mime};base64,${data}` } };
}
