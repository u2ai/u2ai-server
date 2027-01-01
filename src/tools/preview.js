/**
 * @file src/tools/preview.js
 * @module tools/preview
 * @purpose The preview of a picture for the panel: a small copy of it, small enough to
 *          travel in a frame of the bus.
 *
 *   The model sees the picture as itself — a data URL in the part of the image. The panel
 *   used to see the same data URL as **text**, and the bytes of a picture are not text to
 *   read. So the panel gets a preview: the picture itself, in a spoiler.
 *
 *   A frame of the bus holds 64 KiB in one string (`sanitizeValue` of the encoder), and a
 *   frame that does not fit is dropped without a word. So the preview is a copy that is
 *   small by construction: it is cut to the side, encoded as JPEG, and it is only taken
 *   when it fits. A picture that cannot be cut (a format sharp does not know) has no
 *   preview, and the panel shows the text as before.
 *
 * @depends sharp (optional), shared/media-jxl
 * @usedBy tools/tools
 * @exports PREVIEW_LIMIT, picturePreview
 * @ai.tags picture, preview, panel, tools
 * @ai.hint io
 */

import { isJxlBytes, jxlToPng } from '@u2ai/shared/media-jxl';

/** The most bytes of the base64 of a preview: it has to fit a string of the frame. */
export const PREVIEW_LIMIT = 56 * 1024;

/** The sides the preview is tried at, from the biggest to the smallest. */
const SIDES = [640, 480, 320, 200];

/**
 * The preview of a picture: a small JPEG of it, or `null` when it cannot be made.
 *
 * @param {Buffer|Uint8Array} bytes the picture
 * @param {string} [path] the path of the picture, for the caption of the panel
 * @returns {Promise<{ mime: string, data: string, width: number, height: number, bytes: number, path: string }|null>}
 * @exports
 * @ai.hint io
 */
export async function picturePreview(bytes, path = '') {
    let source = bytes;
    if (isJxlBytes(source)) {
        try {
            source = await jxlToPng(source);
        } catch {
            return null;
        }
    }
    let sharp;
    try {
        sharp = (await import('sharp')).default;
    } catch {
        // The library is not here: the panel shows the text of the tool as before.
        return null;
    }
    for (const side of SIDES) {
        try {
            const out = await sharp(source, { animated: false })
                .rotate()
                .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 72, mozjpeg: true })
                .toBuffer({ resolveWithObject: true });
            const data = out.data.toString('base64');
            if (data.length <= PREVIEW_LIMIT) {
                return {
                    mime: 'image/jpeg',
                    data,
                    width: Number.isSafeInteger(out.info?.width) ? out.info.width : 0,
                    height: Number.isSafeInteger(out.info?.height) ? out.info.height : 0,
                    bytes: out.data.length,
                    path,
                };
            }
        } catch {
            // The picture is not one sharp can cut: there is no preview of it.
            return null;
        }
    }
    return null;
}
